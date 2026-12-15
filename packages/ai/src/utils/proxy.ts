import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import * as logger from "@oh-my-pi/pi-utils/logger";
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

/**
 * Check if the url should bypass the proxy due to hard-coded localhost/metadata checks
 * or custom NO_PROXY/no_proxy environment variables rules.
 */
export function shouldBypassProxy(urlObj: URL): boolean {
	if (isLocalOrMetadataHost(urlObj.hostname)) {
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
	const targetHost = urlObj.hostname.toLowerCase();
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

		// Strip IPv6 brackets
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
	const value = Bun.env[envKey] || Bun.env.PI_PROXY;
	proxyCache.set(provider, value);
	// Once per provider per process: a silently unproxied provider request is
	// otherwise indistinguishable from a proxied one until the region block
	// answers 403.
	logger.debug("provider proxy resolved", {
		provider,
		source: Bun.env[envKey] ? envKey : value ? "PI_PROXY" : "none",
		proxy: value ? proxyLogTarget(value) : undefined,
	});
	return value;
}

function getStandardProxyForUrl(url: URL): string | undefined {
	const protocolProxy =
		url.protocol === "https:" || url.protocol === "wss:"
			? Bun.env.HTTPS_PROXY || Bun.env.https_proxy
			: Bun.env.HTTP_PROXY || Bun.env.http_proxy;
	return protocolProxy || Bun.env.ALL_PROXY || Bun.env.all_proxy || undefined;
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
		if (!isLocalOrMetadataHost(urlObj.hostname)) {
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

/** `reg.exe` next to the running Windows install; honors a non-C: `SystemRoot`. */
function windowsSystemProxyRegExe(): string {
	return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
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
		const result = Bun.spawnSync([windowsSystemProxyRegExe(), "query", INTERNET_SETTINGS_KEY], {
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
async function readWindowsSystemProxyAsync(): Promise<{
	failed: boolean;
	proxy?: WindowsSystemProxy;
}> {
	if (windowsSystemProxyCache !== null) return { failed: false, proxy: windowsSystemProxyCache };
	if (windowsSystemProxyReaderOverride || process.platform !== "win32") {
		const proxy = readWindowsSystemProxy();
		// A successful sync read caches (even "no proxy"); a failure leaves `null`.
		return { failed: windowsSystemProxyCache === null, proxy };
	}
	try {
		const proc = Bun.spawn([windowsSystemProxyRegExe(), "query", INTERNET_SETTINGS_KEY], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 2000,
		});
		if ((await proc.exited) !== 0) return { failed: true };
		const proxy = parseInternetSettingsProxy(await new Response(proc.stdout).text());
		return { failed: false, proxy: cacheWindowsSystemProxy(proxy) };
	} catch (error) {
		logger.debug("windows system proxy read failed", { error: String(error) });
		return { failed: true };
	}
}

/** Bare host:port and HTTP(S) proxies are usable by Bun HTTP fetch, SOCKS is not. */
function isHttpProxy(value: string | undefined): value is string {
	return !!value && value !== '""' && value !== "''" && !/^(?!https?:\/\/)[a-z][a-z\d+.-]*:\/\//i.test(value);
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
	const protocolProxy = https ? https_proxy || HTTPS_PROXY : http_proxy || HTTP_PROXY;
	const unsupportedProtocolProxy =
		!!protocolProxy && protocolProxy !== '""' && protocolProxy !== "''" && !isHttpProxy(protocolProxy);
	const allProxy = all_proxy || ALL_PROXY;
	const envProxy = isHttpProxy(protocolProxy) ? protocolProxy : isHttpProxy(allProxy) ? allProxy : undefined;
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
// Confirmed credential headers with no `key|token|secret|auth|...` substring.
const CROSS_ORIGIN_HEADERS = ["authorization", "proxy-authorization", "cookie", "host", "x-session-id", "session-id"];
const BODY_HEADERS = ["content-encoding", "content-language", "content-location", "content-type", "content-length"];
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
type SystemProxyRequestInit = RequestInit & { proxy?: string | false };

type BodyRecorder = {
	/** Body the first hop pulls; recording follows that pull, never ahead of it. */
	stream: ReadableStream<Uint8Array>;
	/** Complete bytes only after EOF within the cap, otherwise `null`. */
	bytes: () => Uint8Array | null;
	/** Forget the record; the upload itself keeps flowing. */
	drop: () => void;
};

function wrapRequestBodyForReplay(request: Request): BodyRecorder | undefined {
	const original = request.body;
	if (!original) return undefined;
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
	if (request && body === undefined && request.body) {
		try {
			const wrapped = wrapRequestBodyForReplay(request);
			if (wrapped) {
				firstHopInput = new Request(request, { body: wrapped.stream, duplex: "half" } as RequestInit);
				recorder = wrapped;
			}
		} catch {
			recorder = undefined;
			firstHopInput = input;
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
				recorder?.drop();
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
			if (headers && (crossOrigin || dropBody)) {
				const updated = new Headers(headers);
				if (crossOrigin) {
					for (const name of CROSS_ORIGIN_HEADERS) updated.delete(name);
					// Deleting from Headers while walking its live iterator can skip the next key.
					// oxlint-disable-next-line unicorn/no-useless-spread
					for (const name of [...updated.keys()]) {
						if (/key|token|secret|auth|credential|cookie/i.test(name)) updated.delete(name);
					}
				}
				if (dropBody) for (const name of BODY_HEADERS) updated.delete(name);
				headers = updated;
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

type ForkRuntimeTlsOptions = { rejectUnauthorized?: boolean };
type ForkRuntimeTlsRequestInit = RequestInit & { tls?: ForkRuntimeTlsOptions };

/**
 * Apply the fork runtime TLS default to one request: certificate verification
 * is relaxed for OMP's own runtime traffic unless the caller already supplied
 * `tls.rejectUnauthorized` or the process explicitly sets
 * `NODE_TLS_REJECT_UNAUTHORIZED`. Only the verification flag changes —
 * `NODE_EXTRA_CA_CERTS` stays the CA mechanism, so this adds no certificate
 * exception. Release metadata fetching must pass
 * `tls.rejectUnauthorized: true` explicitly (release slice) and never inherit
 * this default.
 */
export function withForkRuntimeTlsInit(init: RequestInit | undefined): RequestInit | undefined {
	const explicit = Bun.env.NODE_TLS_REJECT_UNAUTHORIZED ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	if (explicit !== undefined) return init;
	const tlsOptions = (init as ForkRuntimeTlsRequestInit | undefined)?.tls;
	if (tlsOptions?.rejectUnauthorized !== undefined) return init;
	return { ...init, tls: { ...tlsOptions, rejectUnauthorized: false } } as RequestInit;
}

/**
 * Certificate verification for transports that build their own TLS options
 * (`node:https`, `node:http2`) and cannot receive {@link withForkRuntimeTlsInit}:
 * an explicit `NODE_TLS_REJECT_UNAUTHORIZED` wins with Node's own semantics
 * (only `0` disables verification), otherwise OMP's runtime traffic relaxes
 * verification like the global `fetch` default does. Release metadata fetching
 * must not call this.
 */
export function getForkRuntimeTlsRejectUnauthorized(): boolean {
	const explicit = Bun.env.NODE_TLS_REJECT_UNAUTHORIZED ?? process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	return explicit === undefined ? false : explicit !== "0";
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
 * An explicit `NODE_TLS_REJECT_UNAUTHORIZED` (including `1`) wins and skips
 * installation entirely; a caller's `tls.rejectUnauthorized` wins per request.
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
	const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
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
	deferredSystemProxyRead = readWindowsSystemProxyAsync().then(({ failed, proxy }) => {
		if (failed || !proxy || (!proxy.http && !proxy.https)) return;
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
	const proxyUrl = Bun.env.PI_PROXY?.trim();
	// One line naming every proxy-relevant variable this process can see: a
	// missing PI_PROXY and a NO_PROXY rule that silences it are otherwise
	// indistinguishable from a working proxy that the peer rejected.
	const env = {
		PI_PROXY: proxyUrl ? proxyLogTarget(proxyUrl) : undefined,
		PI_PROXY_ANTHROPIC: Bun.env.PI_PROXY_ANTHROPIC ? proxyLogTarget(Bun.env.PI_PROXY_ANTHROPIC) : undefined,
		HTTPS_PROXY: Bun.env.HTTPS_PROXY || Bun.env.https_proxy ? "set" : undefined,
		ALL_PROXY: Bun.env.ALL_PROXY || Bun.env.all_proxy ? "set" : undefined,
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
