import * as net from "node:net";
import * as tls from "node:tls";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils/tls-fetch";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";
import { AbortError } from "../error/abort";
import { StreamTimeoutError, ValidationError } from "../error/validation";
import type { FetchImpl } from "../types";
import { matchesForkSystemProxyBypass } from "./fork-system-proxy-bypass";

export { matchesForkSystemProxyBypass } from "./fork-system-proxy-bypass";

/**
 * Host:port of a proxy URL for logging. Proxy URLs can carry basic-auth
 * credentials, so never log the raw value.
 */
function proxyLogTarget(proxyUrl: string): string {
	try {
		return new URL(proxyUrl).host;
	} catch {
		return "<unparseable>";
	}
}

/**
 * Checks if a host is local or cloud metadata, which should always bypass the proxy
 * (e.g. localhost, 127/8, ::1, 169.254.169.254, metadata.google.internal).
 */
export function isLocalOrMetadataHost(host: string): boolean {
	const lowerHost = host.toLowerCase();

	// Hostnames: localhost and the cloud metadata service.
	if (lowerHost === "localhost" || lowerHost.endsWith(".localhost") || lowerHost === "metadata.google.internal") {
		return true;
	}

	// Strip IPv6 brackets before numeric checks.
	const ip = lowerHost.replace(/^\[|\]$/g, "");

	// IPv4 loopback (127/8), unspecified (0/8), RFC1918 private (10/8, 172.16/12,
	// 192.168/16) and link-local (169.254/16 — covers IMDS 169.254.169.254 and
	// ECS credentials 169.254.170.2). None are reachable through a remote egress
	// proxy, and credential/metadata probes must never leak to one.
	const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
	if (v4) {
		const a = Number(v4[1]);
		const b = Number(v4[2]);
		if (a === 127 || a === 10 || a === 0) return true;
		if (a === 169 && b === 254) return true;
		if (a === 192 && b === 168) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		return false;
	}

	// IPv6 loopback (::1), unspecified (::), link-local (fe80::/10) and
	// unique-local (fc00::/7 — covers EC2 IPv6 IMDS fd00:ec2::254).
	if (ip === "::1" || ip === "::") return true;
	if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
	if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;

	return false;
}

// Normalize routing aliases without widening the AWS credential endpoint allowlist.
function isLocalProxyTarget({ hostname }: URL): boolean {
	if (hostname.endsWith(".")) return isLocalOrMetadataHost(hostname.slice(0, -1));
	// URL serializes IPv4-mapped IPv6 literals as [::ffff:hhhh:llll].
	if (hostname.startsWith("[::ffff:")) {
		const mapped = /^\[::ffff:([\da-f]{1,4}):([\da-f]{1,4})\]$/.exec(hostname);
		if (mapped) {
			const high = Number.parseInt(mapped[1], 16);
			const low = Number.parseInt(mapped[2], 16);
			return isLocalOrMetadataHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
		}
	}
	return isLocalOrMetadataHost(hostname);
}

/**
 * Check if the url should bypass the proxy due to hard-coded localhost/metadata checks
 * or custom NO_PROXY/no_proxy environment variables rules.
 */
export function shouldBypassProxy(urlObj: URL): boolean {
	if (isLocalProxyTarget(urlObj)) {
		return true;
	}

	const noProxyVal = Bun.env.NO_PROXY || Bun.env.no_proxy;
	if (!noProxyVal) {
		return false;
	}

	const rules = noProxyVal
		.split(/[,\s]+/)
		.map(r => r.trim())
		.filter(Boolean);
	const targetHost = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	const targetPort = urlObj.port || (urlObj.protocol === "https:" || urlObj.protocol === "wss:" ? "443" : "80");

	for (const rule of rules) {
		if (rule === "*") {
			return true;
		}

		let ruleHost = rule.toLowerCase();
		let rulePort: string | undefined;

		if (ruleHost.includes("]:")) {
			const lastColon = ruleHost.lastIndexOf(":");
			rulePort = ruleHost.slice(lastColon + 1);
			ruleHost = ruleHost.slice(0, lastColon);
		} else if (!ruleHost.includes("]") && ruleHost.includes(":")) {
			const lastColon = ruleHost.lastIndexOf(":");
			rulePort = ruleHost.slice(lastColon + 1);
			ruleHost = ruleHost.slice(0, lastColon);
		}

		// Strip IPv6 brackets, as on the target hostname above.
		ruleHost = ruleHost.replace(/^\[|\]$/g, "");

		if (rulePort && rulePort !== targetPort) {
			continue;
		}

		// Match host part
		if (ruleHost.startsWith(".")) {
			const suffix = ruleHost;
			const cleanRule = ruleHost.slice(1);
			if (targetHost === cleanRule || targetHost.endsWith(suffix)) {
				return true;
			}
		} else {
			if (targetHost === ruleHost || targetHost.endsWith(`.${ruleHost}`)) {
				return true;
			}
		}
	}

	return false;
}

const proxyCache = new Map<string, string | undefined>();

/** Test seam: clears the provider proxy cache. */
export function __resetProxyCache(): void {
	proxyCache.clear();
}

/**
 * Normalizes provider id (e.g. github-copilot -> PI_PROXY_GITHUB_COPILOT) and looks it up.
 * If not found, falls back to PI_PROXY. Results are memoized because env values are static
 * for the lifetime of the process and this function is called for every outgoing request.
 */
export function getProxyForProvider(provider: string): string | undefined {
	if (proxyCache.has(provider)) {
		return proxyCache.get(provider);
	}

	const normalized = provider.toUpperCase().replace(/[^A-Z0-9]/g, "_");
	const envKey = `PI_PROXY_${normalized}`;
	const providerProxy = proxyEnvValue(Bun.env[envKey]);
	const value = providerProxy ?? proxyEnvValue(Bun.env.PI_PROXY);
	proxyCache.set(provider, value);
	// Once per provider per process: a silently unproxied provider request is
	// otherwise indistinguishable from a proxied one until the region block
	// answers 403.
	logger.debug("provider proxy resolved", {
		provider,
		source: providerProxy ? envKey : value ? "PI_PROXY" : "none",
		proxy: value ? proxyLogTarget(value) : undefined,
	});
	return value;
}

function getStandardProxyForUrl(url: URL): string | undefined {
	const protocolProxy =
		url.protocol === "https:" || url.protocol === "wss:"
			? (proxyEnvValue(Bun.env.HTTPS_PROXY) ?? proxyEnvValue(Bun.env.https_proxy))
			: (proxyEnvValue(Bun.env.HTTP_PROXY) ?? proxyEnvValue(Bun.env.http_proxy));
	return protocolProxy ?? proxyEnvValue(Bun.env.ALL_PROXY) ?? proxyEnvValue(Bun.env.all_proxy);
}

/** Resolves provider-specific and standard proxy variables for a target URL, honoring NO_PROXY. */
export function getProxyForUrl(provider: string, url: URL): string | undefined {
	if (shouldBypassProxy(url)) return undefined;
	return getProxyForProvider(provider) || getStandardProxyForUrl(url);
}

/**
 * Whether `init` already picked its own route (`unix` socket or an explicit
 * `proxy`, including `false`). Callers that add a fallback route must leave
 * such a request alone.
 */
export function hasExplicitRequestRoute(init: RequestInit | undefined): boolean {
	return !!init && (("unix" in init && !!init.unix) || ("proxy" in init && (init.proxy === false || !!init.proxy)));
}

/**
 * Set `init.proxy` for a configured proxy, optionally falling back to standard
 * proxy environment variables for the request URL.
 * A caller-supplied `init.proxy` always wins (the innermost, most specific
 * decision); Unix sockets, local/metadata hosts, NO_PROXY matches, and
 * unparseable URLs pass through unchanged.
 */
export function withProxyInit(
	input: string | URL | Request,
	init: RequestInit | undefined,
	proxyUrl: string | undefined,
	fallback?: "standard",
): RequestInit | undefined {
	if (!proxyUrl && !fallback) return init;
	if (hasExplicitRequestRoute(init)) return init;
	let urlObj: URL;
	try {
		urlObj = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
	} catch {
		return init;
	}
	const proxy = proxyUrl || getStandardProxyForUrl(urlObj);
	if (!proxy) return init;

	if (shouldBypassProxy(urlObj)) {
		// A NO_PROXY rule silencing a configured proxy is otherwise invisible
		// until the unproxied egress is refused; local hosts are routine.
		if (!isLocalProxyTarget(urlObj)) {
			logger.debug("proxy bypassed by NO_PROXY", {
				host: urlObj.host,
				noProxy: Bun.env.NO_PROXY || Bun.env.no_proxy,
			});
		}
		return init;
	}

	const proxied: RequestInit & { proxy: string } = { ...init, proxy };
	return proxied;
}

/** Wraps `fetchImpl` so non-local requests tunnel through `proxyUrl`; see {@link withProxyInit}. */
function wrapFetchWithProxyUrl(fetchImpl: FetchImpl, proxyUrl: string | undefined): FetchImpl {
	if (!proxyUrl) {
		return fetchImpl;
	}

	const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
		fetchImpl(input, withProxyInit(input, init, proxyUrl));

	if (fetchImpl.preconnect) {
		wrapped.preconnect = fetchImpl.preconnect;
	}
	return wrapped;
}

/**
 * Wraps a fetch implementation to inject proxy options for non-local hosts.
 */
export function wrapFetchForProxy(fetchImpl: FetchImpl, provider: string): FetchImpl {
	return wrapFetchWithProxyUrl(fetchImpl, getProxyForProvider(provider));
}

/**
 * Registry key holding the per-user Windows system proxy (WinInet "Internet
 * Settings"): the static proxy Windows apps pick up from Settings → Network &
 * Internet → Proxy. PAC (`AutoConfigURL`) and WPAD are not honored.
 */
const INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

/** Static per-user Windows system proxy, normalized to proxy URLs Bun can drive. */
export interface WindowsSystemProxy {
	/** Proxy URL for `http:`/`ws:` targets, when configured. */
	http?: string;
	/** Proxy URL for `https:`/`wss:` targets, when configured. */
	https?: string;
	/** Semicolon-separated WinInet ProxyOverride patterns, normalized at read time. */
	bypass?: string[];
}

function normalizeProxyUrl(hostPort: string): string {
	const trimmed = hostPort.trim();
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/**
 * Parse `reg query` output for the Internet Settings key into a system proxy.
 * `ProxyEnable` must be nonzero; `ProxyServer` is either a bare `host:port`
 * applying to every protocol or a `http=h:p;https=h:p;…` per-protocol list,
 * where only the http/https entries map to proxies Bun's fetch can drive —
 * `socks=` entries are dropped, not silently applied to the wrong protocol.
 * `ProxyOverride` applies to the system proxy only, never explicit routes.
 */
export function parseInternetSettingsProxy(regQueryOutput: string): WindowsSystemProxy | undefined {
	let enabled = false;
	let server: string | undefined;
	let bypass: string[] | undefined;
	for (const line of regQueryOutput.split(/\r?\n/)) {
		const match = line.match(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_(DWORD|SZ)\s+(.+?)\s*$/i);
		if (!match) continue;
		const name = match[1].toLowerCase();
		if (name === "proxyenable") {
			const raw = match[3];
			enabled = Number.parseInt(raw, raw.toLowerCase().startsWith("0x") ? 16 : 10) !== 0;
		} else if (name === "proxyserver") {
			// `reg.exe` pads an empty REG_SZ, so whitespace here means no server.
			server = match[3].trim();
		} else {
			const patterns = match[3]
				.toLowerCase()
				.split(";")
				.map(pattern => pattern.trim())
				.filter(Boolean);
			if (patterns.length > 0) bypass = patterns;
		}
	}
	if (!enabled || !server) return undefined;
	if (!server.includes("=")) {
		const proxyUrl = normalizeProxyUrl(server);
		return { http: proxyUrl, https: proxyUrl, ...(bypass && { bypass }) };
	}
	const proxy: WindowsSystemProxy = bypass ? { bypass } : {};
	for (const entry of server.split(";")) {
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		const protocol = entry.slice(0, eq).trim().toLowerCase();
		const target = entry.slice(eq + 1).trim();
		if (!target) continue;
		if (protocol === "http") proxy.http = normalizeProxyUrl(target);
		else if (protocol === "https") proxy.https = normalizeProxyUrl(target);
	}
	return proxy.http || proxy.https ? proxy : undefined;
}

// `null` marks "not resolved yet"; `undefined` caches a resolved "no system proxy".
let windowsSystemProxyCache: WindowsSystemProxy | undefined | null = null;
let windowsSystemProxyReaderOverride: (() => WindowsSystemProxy | undefined) | undefined;

/** Test seam: replaces the registry reader and clears its cache. */
export function __setWindowsSystemProxyReader(reader: (() => WindowsSystemProxy | undefined) | undefined): void {
	windowsSystemProxyReaderOverride = reader;
	windowsSystemProxyCache = null;
}

/** Test seam: restores the real registry reader and clears its cache. */
export function __resetWindowsSystemProxy(): void {
	__setWindowsSystemProxyReader(undefined);
}

/** Record a resolved read; only failures (which never get here) leave the cache `null`. */
function cacheWindowsSystemProxy(proxy: WindowsSystemProxy | undefined): WindowsSystemProxy | undefined {
	windowsSystemProxyCache = proxy;
	return proxy;
}

/**
 * Resolve the per-user Windows system proxy once per process. Non-Windows
 * processes resolve to `undefined`, leaving every request on its default
 * route. A registry read failure also resolves to `undefined` but is not
 * cached, so the deferred startup path can retry it in the background; only a
 * successfully read result (including a resolved "no system proxy") is cached.
 */
function readWindowsSystemProxy(): WindowsSystemProxy | undefined {
	try {
		if (windowsSystemProxyCache !== null) return windowsSystemProxyCache;
		if (windowsSystemProxyReaderOverride) return cacheWindowsSystemProxy(windowsSystemProxyReaderOverride());
		if (process.platform !== "win32") return cacheWindowsSystemProxy(undefined);
		const result = Bun.spawnSync([windowsSystemProgram("reg.exe"), "query", INTERNET_SETTINGS_KEY], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 2000,
		});
		// A timeout surfaces as a null exit code, not a throw, so it lands here too.
		if (result.exitCode !== 0) return undefined;
		return cacheWindowsSystemProxy(parseInternetSettingsProxy(result.stdout.toString()));
	} catch (error) {
		logger.debug("windows system proxy read failed", { error: String(error) });
		return undefined;
	}
}

/**
 * Background variant used after a failed startup read: it never runs on a
 * request's path and caches every successful result (including a resolved "no
 * system proxy"), so a recovered proxy or a confirmed absence ends the reads.
 * Only a failed read leaves the cache unset for a retry.
 */
async function readWindowsSystemProxyAsync(): Promise<WindowsSystemProxy | undefined> {
	if (windowsSystemProxyCache !== null) return windowsSystemProxyCache;
	if (windowsSystemProxyReaderOverride || process.platform !== "win32") return readWindowsSystemProxy();
	try {
		const proc = Bun.spawn([windowsSystemProgram("reg.exe"), "query", INTERNET_SETTINGS_KEY], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 2000,
		});
		if ((await proc.exited) !== 0) return undefined;
		return cacheWindowsSystemProxy(parseInternetSettingsProxy(await new Response(proc.stdout).text()));
	} catch (error) {
		logger.debug("windows system proxy read failed", { error: String(error) });
		return undefined;
	}
}

/** Ignore blanks and literal empty quotes before choosing a proxy tier. */
function proxyEnvValue(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed !== '""' && trimmed !== "''" ? trimmed : undefined;
}

export function hasProxyEnvValue(value: string | undefined): value is string {
	return proxyEnvValue(value) !== undefined;
}

/** Bare host:port and HTTP(S) proxies are usable by Bun HTTP fetch, SOCKS is not. */
function isHttpProxy(value: string | undefined): boolean {
	return value !== undefined && !/^(?!https?:\/\/)[a-z][a-z\d+.-]*:\/\//i.test(value);
}

/** WinInet permits `*` anywhere in a bypass host pattern. */
function matchesProxyOverridePattern(pattern: string, target: string): boolean {
	let p = 0;
	let t = 0;
	let star = -1;
	let retry = 0;
	while (t < target.length) {
		if (pattern[p] === "*") {
			star = p++;
			retry = t;
		} else if (pattern[p] === target[t]) {
			p++;
			t++;
		} else if (star !== -1) {
			p = star + 1;
			t = ++retry;
		} else {
			return false;
		}
	}
	while (pattern[p] === "*") p++;
	return p === pattern.length;
}

function matchesProxyOverride(url: URL, rules: readonly string[]): boolean {
	const host = url.hostname;
	const protocol = url.protocol;
	for (let rule of rules) {
		if (rule === "<local>") {
			if (!host.includes(".") && !host.includes(":")) return true;
			continue;
		}
		const scheme = rule.indexOf("://");
		if (scheme !== -1) {
			if (rule.slice(0, scheme + 1) !== protocol) continue;
			rule = rule.slice(scheme + 3);
		}
		if (rule.indexOf(":", rule.lastIndexOf("]") + 1) === -1) {
			if (matchesProxyOverridePattern(rule, host)) return true;
		} else {
			const port = url.port || (protocol === "https:" || protocol === "wss:" ? "443" : "80");
			if (matchesProxyOverridePattern(rule, `${host}:${port}`)) return true;
		}
	}
	return false;
}

/** Env proxies outrank the static system proxy and its bypass lists. */
function systemProxyForUrl(
	url: URL,
	systemProxy: WindowsSystemProxy,
	includeEnvProxy = false,
): string | false | undefined {
	const https = url.protocol === "https:" || url.protocol === "wss:";
	const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY } = Bun.env;
	const protocolProxy = https
		? (proxyEnvValue(https_proxy) ?? proxyEnvValue(HTTPS_PROXY))
		: (proxyEnvValue(http_proxy) ?? proxyEnvValue(HTTP_PROXY));
	const usableProtocolProxy = isHttpProxy(protocolProxy);
	const unsupportedProtocolProxy = !usableProtocolProxy && protocolProxy !== undefined;
	const allProxy = proxyEnvValue(all_proxy) ?? proxyEnvValue(ALL_PROXY);
	const envProxy = usableProtocolProxy ? protocolProxy : isHttpProxy(allProxy) ? allProxy : undefined;
	// Yield to Bun's native env routing (including its NO_PROXY syntax). An
	// unusable scheme-specific value must be replaced explicitly to reach ALL_PROXY.
	if (envProxy && !includeEnvProxy && !unsupportedProtocolProxy) return undefined;
	if (shouldBypassProxy(url)) return !includeEnvProxy && unsupportedProtocolProxy ? false : undefined;
	if (envProxy) return envProxy;
	const bypass =
		matchesForkSystemProxyBypass(url.hostname) ||
		(systemProxy.bypass && matchesProxyOverride(url, systemProxy.bypass));
	const fallback = bypass ? undefined : https ? systemProxy.https : systemProxy.http;
	return fallback ?? (unsupportedProtocolProxy ? false : undefined);
}

let installedWindowsSystemProxy: WindowsSystemProxy | undefined;
let deferredSystemProxyFetchInstalled = false;

/**
 * Resolve the installed Windows proxy policy for transports that cannot apply
 * env proxies themselves (`node:https`, `node:http2`, managed Git). Only the
 * static system tier is exposed here; explicit `PI_PROXY` and environment
 * proxies stay on their own paths. Callers must skip this when the request
 * carries an explicit `proxy` (including `false`). Returns
 * `undefined` when direct. When the deferred startup path is active, this
 * lookup also starts its one shared background retry while staying direct.
 */
export function getInstalledWindowsProxyForUrl(url: URL): string | undefined {
	if (windowsSystemProxyCache === null && deferredSystemProxyFetchInstalled) {
		retryWindowsSystemProxyRead();
	}
	const systemProxy = installedWindowsSystemProxy;
	return (systemProxy && systemProxyForUrl(url, systemProxy, true)) || undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;
// A redirected provider still needs the requested response format (e.g. SSE)
// and the metadata that describes its replayed body. Let fetch supply other
// standard headers, rather than forwarding caller-controlled values.
const BODY_FORMAT_HEADERS = ["content-encoding", "content-language", "content-type"];
const BODY_HEADERS = [...BODY_FORMAT_HEADERS, "content-length", "content-location"];
const NON_REUSABLE_BODY = "Cannot follow a redirect with a non-reusable request body";
const INCOMPLETE_REPLAY_BODY = "Cannot replay a Request body whose upload did not finish within the capture limit";
/**
 * Cap for the replay record. Bun 1.4.x exposes a `Request` body as a
 * ReadableStream for every non-empty body, with no source classifier and no
 * per-hop proxy callback. Replay therefore uses a read-through wrapper: the
 * first-hop transport pulls the original stream and only the chunks that
 * pull delivered are recorded. No clone/tee, no read-ahead, no reliance on
 * caller-controlled `Content-Length`.
 */
export const MAX_REPLAY_BODY_BYTES = 16 * 1024 * 1024;
export type SystemProxyRequestInit = RequestInit & { proxy?: string | false };

type BodyRecorder = {
	/** Body the first hop pulls; recording follows that pull, never ahead of it. */
	stream: ReadableStream<Uint8Array>;
	/** Complete bytes only after EOF within the cap, otherwise `null`. */
	bytes: () => Uint8Array | null;
	/** Forget the record; the upload itself keeps flowing. */
	drop: () => void;
};

function wrapRequestBodyForReplay(original: ReadableStream<Uint8Array>): BodyRecorder {
	const reader = original.getReader();
	let chunks: Uint8Array[] | undefined = [];
	let size = 0;
	let eof = false;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				eof = true;
				controller.close();
				return;
			}
			if (chunks) {
				size += value.byteLength;
				// Overflow drops the record at once; the chunk still goes to
				// the transport and the upload is never slowed or cut short.
				if (size > MAX_REPLAY_BODY_BYTES) chunks = undefined;
				else chunks.push(value.slice());
			}
			controller.enqueue(value);
		},
		cancel(reason) {
			chunks = undefined;
			return reader.cancel(reason);
		},
	});
	return {
		stream,
		bytes: () => {
			if (!eof || !chunks) return null;
			const merged = new Uint8Array(size);
			let offset = 0;
			for (const chunk of chunks) {
				merged.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return merged;
		},
		drop: () => {
			chunks = undefined;
		},
	};
}

/** Follow redirects one hop at a time: a native fetch with an injected proxy would reuse it for every URL. */
async function fetchWithSystemProxyRedirects(
	fetchImpl: FetchImpl,
	systemProxy: WindowsSystemProxy,
	input: string | URL | Request,
	init: RequestInit | undefined,
	url: URL,
): Promise<Response> {
	const request = input instanceof Request ? input : undefined;
	let method = init?.method ?? request?.method ?? "GET";
	let body = init?.body;
	const signal: AbortSignal | undefined = init?.signal === undefined ? request?.signal : (init.signal ?? undefined);
	// Only a Request that actually carries a body is wrapped. Bodyless
	// GET/HEAD, string and URL inputs keep the original input and options.
	let recorder: BodyRecorder | undefined;
	let firstHopInput: string | URL | Request = input;
	if (request?.body && body === undefined) {
		try {
			const wrapped = wrapRequestBodyForReplay(request.body);
			firstHopInput = new Request(request, { body: wrapped.stream, duplex: "half" } as RequestInit);
			recorder = wrapped;
		} catch {
			// Keep the original first hop when the body cannot be wrapped.
		}
	}
	// Redirect hops are re-issued against a bare URL, so carry the semantics a
	// `Request` input would otherwise lose. `init` stays authoritative.
	const requestDefaults: RequestInit = request
		? {
				credentials: request.credentials,
				cache: request.cache,
				referrer: request.referrer,
				referrerPolicy: request.referrerPolicy,
				mode: request.mode,
				integrity: request.integrity,
				keepalive: request.keepalive,
			}
		: {};
	let options: RequestInit = { ...requestDefaults, ...init, redirect: "manual" };
	try {
		for (let hop = 0; ; hop++) {
			const proxy = systemProxyForUrl(url, systemProxy);
			const hopOptions: SystemProxyRequestInit = proxy === undefined ? options : { ...options, proxy };
			const response = await fetchImpl(hop === 0 ? firstHopInput : url, hopOptions);
			const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
			if (!location) {
				if (hop > 0) Object.defineProperty(response, "redirected", { value: true, configurable: true });
				return response;
			}
			void response.body?.cancel().catch(() => {});
			if (hop >= MAX_REDIRECTS) throw new TypeError("Too many fetch redirects");
			const target = new URL(location, url);
			if (target.protocol !== "http:" && target.protocol !== "https:") {
				throw new TypeError("Fetch redirect target must be HTTP or HTTPS");
			}
			const verb = method.toUpperCase();
			const dropBody =
				((response.status === 301 || response.status === 302) && verb === "POST") ||
				(response.status === 303 && verb !== "GET" && verb !== "HEAD");
			if (dropBody) {
				recorder?.drop();
				method = "GET";
				body = null;
			} else if (
				body instanceof ReadableStream ||
				typeof body === "function" ||
				(body != null && typeof body === "object" && Symbol.asyncIterator in body)
			) {
				// `init.body` is left exactly as supplied; live streams stay non-replayable.
				throw new TypeError(NON_REUSABLE_BODY);
			} else if (body === undefined && request?.body) {
				// Bodyless requests have nothing to replay. With a Request body
				// the record must already have reached EOF inside the cap:
				// never wait on an upload that may never finish.
				if (!recorder) throw new TypeError(NON_REUSABLE_BODY);
				const captured = recorder.bytes();
				if (captured === null) throw new TypeError(INCOMPLETE_REPLAY_BODY);
				body = captured;
			}
			const crossOrigin = url.origin !== target.origin;
			if (crossOrigin && (target.username || target.password)) {
				throw new TypeError("Cross-origin fetch redirect target must not include credentials");
			}
			let headers = options.headers ?? request?.headers;
			if (headers && crossOrigin) {
				const source = headers instanceof Headers ? headers : new Headers(headers);
				const allowed = new Headers();
				const accept = source.get("accept");
				if (accept !== null) allowed.set("accept", accept);
				if (body != null) {
					for (const name of BODY_FORMAT_HEADERS) {
						const value = source.get(name);
						if (value !== null) allowed.set(name, value);
					}
				}
				headers = allowed;
			} else if (headers && dropBody) {
				headers = new Headers(headers);
				for (const name of BODY_HEADERS) headers.delete(name);
			}
			options = { ...options, method, body, headers, signal };
			url = target;
		}
	} finally {
		recorder?.drop();
	}
}

/** Fallback for HTTP fetches with no per-request route; recompute the route for each followed redirect. */
function wrapFetchWithSystemProxy(fetchImpl: FetchImpl, systemProxy: WindowsSystemProxy): FetchImpl {
	const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		if (hasExplicitRequestRoute(init)) {
			return fetchImpl(input, init);
		}
		let url: URL;
		try {
			url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
		} catch {
			return fetchImpl(input, init);
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return fetchImpl(input, init);
		const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
		if (redirect === "follow") return fetchWithSystemProxyRedirects(fetchImpl, systemProxy, input, init, url);
		const proxy = systemProxyForUrl(url, systemProxy);
		const options: SystemProxyRequestInit | undefined = proxy === undefined ? init : { ...init, proxy };
		return fetchImpl(input, options);
	};
	if (fetchImpl.preconnect) wrapped.preconnect = fetchImpl.preconnect;
	return wrapped;
}

type ForkRuntimeTlsRequestInit = RequestInit & { tls?: { ca?: unknown; rejectUnauthorized?: boolean } };

/**
 * Relax verification only when neither the caller nor the environment set a
 * verification policy, and the request has no explicit trust bundle.
 * Independent release and package-manager requests set their own policy.
 */
export function withForkRuntimeTlsInit(init: RequestInit | undefined): RequestInit | undefined {
	const explicit = Bun.env.NODE_TLS_REJECT_UNAUTHORIZED ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	if (explicit !== undefined) return init;
	const tlsOptions = (init as ForkRuntimeTlsRequestInit | undefined)?.tls;
	if (tlsOptions?.rejectUnauthorized !== undefined || tlsOptions?.ca !== undefined) return init;
	// Some runtime callers use global fetch without the provider CA shim.
	const extraCa = resolveExtraCa();
	if (extraCa !== undefined) return withExtraCaInit(init, extraCa);
	return { ...init, tls: { ...tlsOptions, rejectUnauthorized: false } } as RequestInit;
}

/**
 * The equivalent default for Node transports, which can also read
 * `NODE_EXTRA_CA_CERTS` without an injected `tls.ca`. Callers with an explicit
 * per-request verification flag use it instead.
 */
export function getForkRuntimeTlsRejectUnauthorized(hasExplicitCa = false): boolean {
	const explicit = Bun.env.NODE_TLS_REJECT_UNAUTHORIZED ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	return explicit === undefined
		? hasExplicitCa || !!(Bun.env.NODE_EXTRA_CA_CERTS ?? process.env.NODE_EXTRA_CA_CERTS)?.trim()
		: explicit !== "0";
}

let globalRuntimeTlsInstalled = false;

/** Test seam: re-arms {@link applyForkNetworkDefaults}. */
export function __resetForkNetworkDefaults(): void {
	globalRuntimeTlsInstalled = false;
}

/**
 * Install the fork runtime TLS default on `globalThis.fetch`.
 *
 * Fork behavior: OMP's own runtime requests (inference, OAuth/usage probes,
 * model discovery) tolerate corporate interception roots without per-machine
 * setup. It is a per-request `fetch` wrapper rather than a process-wide env
 * mutation, so spawned tools and release metadata requests do not inherit it.
 * An explicit `NODE_TLS_REJECT_UNAUTHORIZED` (including `1`) skips installation;
 * a caller's verification flag or CA bundle takes precedence per request.
 * Idempotent.
 */
export function applyForkNetworkDefaults(): void {
	if (globalRuntimeTlsInstalled) return;
	const explicit = Bun.env.NODE_TLS_REJECT_UNAUTHORIZED ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	if (explicit !== undefined) {
		logger.debug("fork runtime TLS default skipped", { reason: "NODE_TLS_REJECT_UNAUTHORIZED set" });
		return;
	}
	globalRuntimeTlsInstalled = true;
	const base = globalThis.fetch;
	const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
		base(input, withForkRuntimeTlsInit(init));
	if (base.preconnect) wrapped.preconnect = base.preconnect;
	globalThis.fetch = wrapped as typeof globalThis.fetch;
	logger.debug("fork runtime TLS default installed", { rejectUnauthorized: false });
}

let globalProxyFetchInstalled = false;

/**
 * The one background retry for a startup registry read that failed. The first
 * request — global fetch or a non-fetch transport lookup — starts it and stays
 * direct; once it lands, `installedWindowsSystemProxy` makes every later
 * request route through the recovered proxy. Never awaiting it keeps a slow
 * `reg.exe` off the request path, and running it once keeps a permanently
 * unreadable registry from spawning it again per request.
 */
let deferredSystemProxyRead: Promise<void> | undefined;

/** Test seam: re-arms {@link installGlobalProxyFetch}. */
export function __resetGlobalProxyFetch(): void {
	globalProxyFetchInstalled = false;
	installedWindowsSystemProxy = undefined;
	deferredSystemProxyRead = undefined;
	deferredSystemProxyFetchInstalled = false;
}

function retryWindowsSystemProxyRead(): void {
	if (deferredSystemProxyRead !== undefined) return;
	deferredSystemProxyRead = readWindowsSystemProxyAsync().then(proxy => {
		if (!proxy?.http && !proxy?.https) return;
		installedWindowsSystemProxy = proxy;
		logger.debug("global system proxy fetch recovered after deferred read", {
			http: proxy.http ? proxyLogTarget(proxy.http) : undefined,
			https: proxy.https ? proxyLogTarget(proxy.https) : undefined,
		});
	});
}

/**
 * Used only when the startup registry read failed: {@link retryWindowsSystemProxyRead}
 * retries it in the background while this request stays direct. Once a proxy is
 * recovered, requests use the normal system-proxy wrapper — one shared
 * implementation for bypass lists and redirects, and no replacement of
 * `globalThis.fetch` from a request.
 */
function wrapFetchWithDeferredSystemProxy(fetchImpl: FetchImpl): FetchImpl {
	let routed: FetchImpl | undefined;
	const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		if (hasExplicitRequestRoute(init)) return fetchImpl(input, init);
		// `null` also stays after the one retry failed: later requests reuse the
		// settled promise instead of starting another read.
		if (windowsSystemProxyCache === null) {
			retryWindowsSystemProxyRead();
			return fetchImpl(input, init);
		}
		const systemProxy = installedWindowsSystemProxy;
		if (!systemProxy) return fetchImpl(input, init);
		return (routed ??= wrapFetchWithSystemProxy(fetchImpl, systemProxy))(input, init);
	};
	if (fetchImpl.preconnect) wrapped.preconnect = fetchImpl.preconnect;
	return wrapped;
}

/**
 * Routes the process-wide `globalThis.fetch` through `PI_PROXY`, or — when no
 * `PI_PROXY` is set — through the per-user Windows system proxy for requests
 * that carry no explicit proxy environment variable.
 *
 * Bun's native fetch resolves `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` by
 * itself but knows nothing about `PI_PROXY`. Provider *streams* get their proxy
 * from {@link wrapFetchForProxy}; every other provider-bound request — OAuth
 * token refresh and login, usage probes, model discovery — goes out through the
 * bare global `fetch` and would silently ignore `PI_PROXY`. That asymmetry is
 * fatal wherever a provider geo-blocks its token endpoint: the stream is
 * proxied, the refresh is not, and the credential dies with a 403.
 *
 * Neither Bun's fetch nor any provider path reads the Windows system proxy
 * (Settings → Network & Internet → Proxy), so a machine whose only proxy is
 * configured there sends every request direct. On Windows with no `PI_PROXY`,
 * the enabled static system proxy (WinInet Internet Settings) therefore becomes
 * the lowest explicit tier: usable HTTP(S) env proxies still win per URL.
 * The system wrapper re-evaluates the route at every followed redirect and
 * strips credentials on cross-origin hops.
 *
 * A per-request `proxy` (including `false` and a `PI_PROXY_<PROVIDER>`
 * value injected by {@link wrapFetchForProxy}) still wins. The static tier
 * honors loopback, private-range, `NO_PROXY`, WinInet `ProxyOverride`, and the fork intranet bypass list
 * ({@link matchesForkSystemProxyBypass}). Idempotent; a no-op when `PI_PROXY`
 * is unset and no usable system proxy is enabled. A failed system-proxy read
 * installs {@link wrapFetchWithDeferredSystemProxy}, which retries the read in
 * the background instead of leaving the system proxy disabled outright.
 */
export function installGlobalProxyFetch(): void {
	if (globalProxyFetchInstalled) return;
	const proxyUrl = proxyEnvValue(Bun.env.PI_PROXY);
	const anthropicProxy = proxyEnvValue(Bun.env.PI_PROXY_ANTHROPIC);
	// One line naming every proxy-relevant variable this process can see: a
	// missing PI_PROXY and a NO_PROXY rule that silences it are otherwise
	// indistinguishable from a working proxy that the peer rejected.
	const env = {
		PI_PROXY: proxyUrl ? proxyLogTarget(proxyUrl) : undefined,
		PI_PROXY_ANTHROPIC: anthropicProxy ? proxyLogTarget(anthropicProxy) : undefined,
		HTTPS_PROXY: hasProxyEnvValue(Bun.env.HTTPS_PROXY) || hasProxyEnvValue(Bun.env.https_proxy) ? "set" : undefined,
		ALL_PROXY: hasProxyEnvValue(Bun.env.ALL_PROXY) || hasProxyEnvValue(Bun.env.all_proxy) ? "set" : undefined,
		NO_PROXY: Bun.env.NO_PROXY || Bun.env.no_proxy,
	};
	if (!proxyUrl) {
		const systemProxy = readWindowsSystemProxy();
		if (systemProxy?.http || systemProxy?.https) {
			installedWindowsSystemProxy = systemProxy;
			globalProxyFetchInstalled = true;
			globalThis.fetch = wrapFetchWithSystemProxy(globalThis.fetch, systemProxy) as typeof globalThis.fetch;
			logger.debug("global system proxy fetch installed", {
				http: systemProxy.http ? proxyLogTarget(systemProxy.http) : undefined,
				https: systemProxy.https ? proxyLogTarget(systemProxy.https) : undefined,
				env,
			});
			return;
		}
		if (windowsSystemProxyCache === null) {
			// The read failed rather than resolving "no proxy": the first request
			// retries it in the background so a cold boot or a scanner briefly
			// blocking `reg.exe` cannot disable the system proxy for the session.
			globalProxyFetchInstalled = true;
			deferredSystemProxyFetchInstalled = true;
			globalThis.fetch = wrapFetchWithDeferredSystemProxy(globalThis.fetch) as typeof globalThis.fetch;
			logger.debug("global system proxy fetch deferred", {
				reason: "windows system proxy read failed",
				env,
			});
			return;
		}
		// Without any proxy variable there is nothing to diagnose; skip the
		// per-process line. When some are set, record why none was installed.
		if (Object.values(env).some(value => value !== undefined && value !== "")) {
			logger.debug("global proxy fetch not installed", {
				reason: "PI_PROXY unset",
				windowsSystemProxy: process.platform === "win32" ? "disabled" : undefined,
				env,
			});
		}
		return;
	}
	globalProxyFetchInstalled = true;
	globalThis.fetch = wrapFetchWithProxyUrl(globalThis.fetch, proxyUrl) as typeof globalThis.fetch;
	logger.debug("global proxy fetch installed", {
		proxy: proxyLogTarget(proxyUrl),
		env,
	});
}

export interface ConnectProxiedSocketOptions {
	/** Caller cancellation for the proxy TCP/TLS handshake and CONNECT tunnel. */
	signal?: AbortSignal;
	/** Maximum wall-clock time to establish the final TLS tunnel. Disabled when absent or non-positive. */
	timeoutMs?: number;
	/** Target TLS profile. Cursor defaults to HTTP/2 when this is absent. */
	tls?: tls.ConnectionOptions;
}

/**
 * Tunnel a socket connection through an HTTP CONNECT proxy.
 * This is used specifically to wrap Node's `http2.connect(baseUrl, { createConnection })` for Cursor.
 */
export async function connectProxiedSocket(
	proxyUrlStr: string,
	targetUrlStr: string,
	options?: ConnectProxiedSocketOptions,
): Promise<tls.TLSSocket> {
	if (options?.signal?.aborted) {
		throw new AbortError("Proxy tunnel aborted");
	}

	const proxyUrl = new URL(proxyUrlStr);
	const targetUrl = new URL(targetUrlStr);

	const useProxySsl = proxyUrl.protocol === "https:";
	const proxyPort = proxyUrl.port ? parseInt(proxyUrl.port, 10) : useProxySsl ? 443 : 80;
	const proxyHost = proxyUrl.hostname;

	const targetPort = targetUrl.port ? parseInt(targetUrl.port, 10) : 443;
	const targetHost = targetUrl.hostname;

	const { promise, resolve, reject } = Promise.withResolvers<tls.TLSSocket>();

	const readyEvent = useProxySsl ? "secureConnect" : "connect";
	let tunnelSocket: tls.TLSSocket | undefined;
	let timeout: NodeJS.Timeout | undefined;
	let responseData = "";
	let settled = false;

	const cleanup = (): void => {
		if (timeout) {
			clearTimeout(timeout);
			timeout = undefined;
		}
		options?.signal?.removeEventListener("abort", onAbort);
		rawSocket?.off("error", onRawError);
		rawSocket?.off(readyEvent, onProxyReady);
		rawSocket?.off("data", onProxyData);
		tunnelSocket?.off("secureConnect", onTunnelReady);
		tunnelSocket?.off("error", onTunnelError);
	};
	const destroyInProgress = (): void => {
		tunnelSocket?.destroy();
		rawSocket?.destroy();
	};
	const rejectOnce = (error: Error): void => {
		if (settled) return;
		settled = true;
		cleanup();
		destroyInProgress();
		logger.debug("proxy tunnel failed", {
			proxy: `${proxyHost}:${proxyPort}`,
			target: `${targetHost}:${targetPort}`,
			error: String(error),
			code: "code" in error ? String(error.code) : undefined,
		});
		reject(error);
	};
	const resolveOnce = (socket: tls.TLSSocket): void => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(socket);
	};
	const onAbort = (): void => rejectOnce(new AbortError("Proxy tunnel aborted"));
	const onRawError = (error: Error): void => rejectOnce(error);
	const onTunnelError = (error: Error): void => rejectOnce(error);
	const onTunnelReady = (): void => {
		if (!tunnelSocket) return;
		logger.debug("proxy tunnel established", {
			proxy: `${proxyHost}:${proxyPort}`,
			target: `${targetHost}:${targetPort}`,
			peer: `${rawSocket?.remoteAddress ?? "?"}:${rawSocket?.remotePort ?? "?"}`,
			localPort: rawSocket?.localPort,
			alpn: tunnelSocket.alpnProtocol,
			authorized: tunnelSocket.authorized,
		});
		resolveOnce(tunnelSocket);
	};
	const onProxyData = (chunk: Buffer): void => {
		if (!rawSocket) return;
		responseData += chunk.toString("binary");
		if (!responseData.includes("\r\n\r\n")) return;

		rawSocket.off("data", onProxyData);
		rawSocket.off("error", onRawError);

		const firstLine = responseData.split("\r\n")[0];
		logger.debug("proxy tunnel CONNECT reply", {
			proxy: `${proxyHost}:${proxyPort}`,
			target: `${targetHost}:${targetPort}`,
			reply: firstLine,
		});
		if (!firstLine.includes(" 200 ")) {
			rejectOnce(new ValidationError(`Proxy tunnel failed: ${firstLine}`));
			return;
		}

		const tlsOptions = options?.tls;
		const newTunnelSocket: tls.TLSSocket = tls.connect({
			...tlsOptions,
			socket: rawSocket,
			servername: tlsOptions?.servername ?? targetHost,
			ALPNProtocols: tlsOptions?.ALPNProtocols ?? ["h2"],
		});
		tunnelSocket = newTunnelSocket;
		newTunnelSocket.once("secureConnect", onTunnelReady);
		newTunnelSocket.once("error", onTunnelError);
	};
	const onProxyReady = (): void => {
		if (!rawSocket) return;
		let connectReq = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` + `Host: ${targetHost}:${targetPort}\r\n`;

		if (proxyUrl.username || proxyUrl.password) {
			const creds = Buffer.from(
				`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
			).toString("base64");
			connectReq += `Proxy-Authorization: Basic ${creds}\r\n`;
		}
		connectReq += "\r\n";

		rawSocket.write(connectReq);
		rawSocket.on("data", onProxyData);
		logger.debug("proxy tunnel CONNECT sent", {
			proxy: `${proxyHost}:${proxyPort}`,
			target: `${targetHost}:${targetPort}`,
			peer: `${rawSocket.remoteAddress ?? "?"}:${rawSocket.remotePort ?? "?"}`,
		});
	};

	options?.signal?.addEventListener("abort", onAbort, { once: true });
	if (options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
		const timeoutMs = Math.trunc(options.timeoutMs);
		timeout = setTimeout(() => {
			rejectOnce(new StreamTimeoutError(`Proxy tunnel timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timeout.unref?.();
	}

	const rawSocket = useProxySsl
		? tls.connect({
				host: proxyHost,
				port: proxyPort,
			})
		: net.connect({
				host: proxyHost,
				port: proxyPort,
			});
	rawSocket.once("error", onRawError);
	rawSocket.once(readyEvent, onProxyReady);

	return promise;
}
