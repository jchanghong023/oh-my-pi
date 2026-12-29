import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	__resetForkNetworkDefaults,
	__resetGlobalProxyFetch,
	__resetProxyCache,
	__resetWindowsSystemProxy,
	__setWindowsSystemProxyReader,
	applyForkNetworkDefaults,
	connectProxiedSocket,
	getForkRuntimeTlsRejectUnauthorized,
	getInstalledWindowsProxyForUrl,
	getProxyForProvider,
	getProxyForUrl,
	installGlobalProxyFetch,
	isLocalOrMetadataHost,
	MAX_REPLAY_BODY_BYTES,
	parseInternetSettingsProxy,
	shouldBypassProxy,
	withForkRuntimeTlsInit,
	wrapFetchForProxy,
} from "@oh-my-pi/pi-ai/utils/proxy";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";

const PROXY = "http://127.0.0.1:24560";

interface SilentProxyServer {
	url: string;
	accepted: Promise<net.Socket>;
	close(): Promise<void>;
}

async function createSilentProxyServer(): Promise<SilentProxyServer> {
	const sockets = new Set<net.Socket>();
	const accepted = Promise.withResolvers<net.Socket>();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.resume();
		socket.on("end", () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
		accepted.resolve(socket);
	});

	const listening = Promise.withResolvers<void>();
	const onError = (error: Error): void => listening.reject(error);
	server.once("error", onError);
	server.listen(0, "127.0.0.1", () => {
		server.off("error", onError);
		listening.resolve();
	});
	await listening.promise;

	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected TCP listener address");

	return {
		url: `http://127.0.0.1:${address.port}`,
		accepted: accepted.promise,
		async close() {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(error => {
				if (error) closed.reject(error);
				else closed.resolve();
			});
			await closed.promise;
		},
	};
}

async function waitForSocketClose(socket: net.Socket): Promise<void> {
	if (socket.destroyed) return;
	const closed = Promise.withResolvers<void>();
	socket.once("close", () => closed.resolve());
	await closed.promise;
}
// Bun may hide standard proxy variables from enumeration.
const HIDDEN_PROXY_KEYS = ["HTTP", "HTTPS", "ALL", "NO"].flatMap(prefix => [
	`${prefix}_PROXY`,
	`${prefix.toLowerCase()}_proxy`,
]);

function proxyEnvKeys(): Set<string> {
	const keys = new Set(HIDDEN_PROXY_KEYS);
	for (const key in Bun.env) {
		if (key.startsWith("PI_PROXY")) keys.add(key);
	}
	return keys;
}

// Snapshot + clear every proxy-related env var so each test starts clean and
// leaves nothing behind for later files.
let saved: Record<string, string | undefined>;

beforeEach(() => {
	// The resolver memoizes per provider for the lifetime of the process;
	// earlier files (e.g. openai-responses-sampling-params) drain real
	// providers with no proxy env set, which would otherwise cache
	// `undefined` past the env writes below.
	__resetProxyCache();
	saved = {};
	for (const key of proxyEnvKeys()) {
		saved[key] = Bun.env[key];
		delete Bun.env[key];
	}
});

afterEach(() => {
	__resetProxyCache();
	for (const key of proxyEnvKeys()) delete Bun.env[key];
	for (const key in saved) {
		const value = saved[key];
		if (value !== undefined) Bun.env[key] = value;
	}
});

describe("getProxyForProvider", () => {
	it.each([
		["sakana", { PI_PROXY_SAKANA: PROXY }, PROXY],
		["github-copilot", { PI_PROXY_GITHUB_COPILOT: PROXY }, PROXY],
		["fallback", { PI_PROXY: PROXY }, PROXY],
		["specific", { PI_PROXY: "http://fallback:1", PI_PROXY_SPECIFIC: PROXY }, PROXY],
		["blank", { PI_PROXY_BLANK: "   ", PI_PROXY: ` ${PROXY} ` }, PROXY],
		["quoted", { PI_PROXY_QUOTED: ' "" ', PI_PROXY: PROXY }, PROXY],
		["empty", { PI_PROXY: " '' " }, undefined],
		["unset", {}, undefined],
	] as const)("resolves the proxy for %s", (provider, env, expected) => {
		Object.assign(Bun.env, env);
		expect(getProxyForProvider(provider)).toBe(expected);
	});
});

describe("getProxyForUrl", () => {
	it("skips empty provider, global and protocol settings before using ALL_PROXY", () => {
		Bun.env.PI_PROXY_OPENAI = "''";
		Bun.env.PI_PROXY = ' "" ';
		Bun.env.HTTPS_PROXY = "  ";
		Bun.env.ALL_PROXY = PROXY;
		expect(getProxyForUrl("openai", new URL("https://api.openai.com/v1"))).toBe(PROXY);
	});

	it("uses protocol-specific standard proxy variables", () => {
		Bun.env.HTTPS_PROXY = "http://secure-proxy:8080";
		Bun.env.HTTP_PROXY = "http://plain-proxy:8080";

		expect(getProxyForUrl("standard-secure-proxy", new URL("wss://api.openai.com/v1/live"))).toBe(
			"http://secure-proxy:8080",
		);
		expect(getProxyForUrl("standard-plain-proxy", new URL("ws://api.openai.com/v1/live"))).toBe(
			"http://plain-proxy:8080",
		);
	});

	it("falls back to ALL_PROXY", () => {
		Bun.env.ALL_PROXY = PROXY;

		expect(getProxyForUrl("standard-all-proxy", new URL("wss://api.openai.com/v1/live"))).toBe(PROXY);
	});

	it("bypasses configured proxies for NO_PROXY targets", () => {
		Bun.env.PI_PROXY_NO_PROXY_TEST = PROXY;
		Bun.env.NO_PROXY = "api.openai.com";

		expect(getProxyForUrl("no-proxy-test", new URL("wss://api.openai.com/v1/live"))).toBeUndefined();
	});
});

describe("Anthropic inference proxy", () => {
	it.each(["HTTPS_PROXY", "https_proxy", "ALL_PROXY"])("sends CONNECT to %s for the dispatched URL", async key => {
		const model = buildModel({
			id: "proxy-test",
			name: "Proxy test",
			provider: "anthropic",
			api: "anthropic-messages",
			baseUrl: "http://configured.invalid",
			input: ["text"],
			contextWindow: 4096,
			maxTokens: 256,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		let connectRequest = "";
		const proxy = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, chunk) {
					connectRequest += chunk.toString();
					if (connectRequest.includes("\r\n\r\n")) {
						socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
					}
				},
			},
		});
		try {
			Bun.env[key] = `http://127.0.0.1:${proxy.port}`;
			const response = transportFetch(model, undefined)("https://anthropic-proxy.invalid/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
				signal: AbortSignal.timeout(1500),
			});
			await expect(response).rejects.toThrow("407 Proxy Authentication Required");
			expect(connectRequest.split("\r\n", 1)[0]).toBe("CONNECT anthropic-proxy.invalid:443 HTTP/1.1");
		} finally {
			proxy.stop(true);
		}
	});
});

describe("proxy bypass rules", () => {
	const local = [
		"localhost",
		"app.localhost",
		"127.5.5.5",
		"10.1.2.3",
		"192.168.1.1",
		"172.16.0.1",
		"172.31.255.255",
		"169.254.169.254",
		"169.254.170.2",
		"metadata.google.internal",
		"::1",
		"fd00:ec2::254",
		"fe80::1",
	];
	const publicHosts = ["api.sakana.ai", "172.15.0.1", "172.32.0.1", "11.0.0.1"];
	const hosts = [...local.map(host => [host, true] as const), ...publicHosts.map(host => [host, false] as const)];
	it.each(hosts)("classifies host %s bypass=%s", (host, bypass) => {
		const hostname = host.includes(":") ? `[${host}]` : host;
		expect(isLocalOrMetadataHost(host)).toBe(bypass);
		expect(shouldBypassProxy(new URL(`https://${hostname}/`))).toBe(bypass);
	});

	it.each([
		["api.sakana.ai", "https://api.sakana.ai/v1", true],
		["api.sakana.ai", "https://api.openai.com/v1", false],
		[".sakana.ai", "https://api.sakana.ai/v1", true],
		[".sakana.ai", "https://sakana.ai/v1", true],
		["sakana.ai", "https://api.sakana.ai/v1", true],
		["*", "https://api.openai.com/v1", true],
		["api.sakana.ai:8080", "https://api.sakana.ai/v1", false],
		["api.sakana.ai:8080", "http://api.sakana.ai:8080/v1", true],
		["api.sakana.ai:443", "wss://api.sakana.ai/v1", true],
	] as const)("applies NO_PROXY=%s to %s", (rule, url, bypass) => {
		Bun.env.NO_PROXY = rule;
		expect(shouldBypassProxy(new URL(url))).toBe(bypass);
	});
});

type FetchCall = { url: string; proxy: unknown };
function captureFetch(calls: FetchCall[]): FetchImpl {
	return async (input, init) => {
		calls.push({
			url: input instanceof Request ? input.url : String(input),
			proxy: (init as { proxy?: unknown } | undefined)?.proxy,
		});
		return new Response("ok");
	};
}

describe("wrapFetchForProxy", () => {
	it.each([
		["https://api.sakana.ai/v1/responses", "sakana", PROXY],
		["http://127.0.0.1:11434/api/chat", "sakana", undefined],
		["https://api.openai.com/v1", "openai", undefined],
		["not a url", "sakana", undefined],
	] as const)("forwards %s for %s", async (url, provider, proxy) => {
		Bun.env.PI_PROXY_SAKANA = PROXY;
		const calls: FetchCall[] = [];
		await wrapFetchForProxy(captureFetch(calls), provider)(url);
		expect(calls).toEqual([{ url, proxy }]);
	});
});

describe("usage provider proxies", () => {
	const CODEX_PROXY = "http://127.0.0.1:24561";
	const ANTHROPIC_PROXY = "http://127.0.0.1:24562";
	const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
	const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

	it.each([
		["both proxies", CODEX_PROXY, ANTHROPIC_PROXY, undefined, CODEX_PROXY],
		["only Codex proxied", CODEX_PROXY, undefined, undefined, CODEX_PROXY],
		["Codex in NO_PROXY", CODEX_PROXY, ANTHROPIC_PROXY, "chatgpt.com", undefined],
	] as const)("routes usage with %s", async (_label, codexProxy, anthropicProxy, noProxy, expectedCodex) => {
		Bun.env.PI_PROXY_OPENAI_CODEX = codexProxy;
		if (anthropicProxy) Bun.env.PI_PROXY_ANTHROPIC = anthropicProxy;
		if (noProxy) Bun.env.NO_PROXY = noProxy;
		const calls: FetchCall[] = [];
		const usageFetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				calls.push({ url, proxy: (init as { proxy?: unknown } | undefined)?.proxy });
				return Response.json(
					url === CODEX_USAGE_URL
						? { rate_limit: { primary_window: { used_percent: 10 } } }
						: url === ANTHROPIC_USAGE_URL
							? { five_hour: { utilization: 10 } }
							: {},
				);
			},
			{ preconnect: fetch.preconnect },
		);
		const storage = await AuthStorage.create(":memory:", { usageFetch });
		try {
			const expires = Date.now() + 3_600_000;
			for (const [provider, access, refresh, accountId] of [
				["openai-codex", "codex-access", "codex-refresh", "acct-codex"],
				["anthropic", "claude-access", "claude-refresh", undefined],
			] as const) {
				await storage.credentials.set(provider, { type: "oauth", access, refresh, expires, accountId });
			}
			await storage.usage.reports();
		} finally {
			storage.close();
		}
		expect(calls).toContainEqual({ url: CODEX_USAGE_URL, proxy: expectedCodex });
		expect(calls).toContainEqual({ url: ANTHROPIC_USAGE_URL, proxy: anthropicProxy });
	});
});

describe("installGlobalProxyFetch", () => {
	const nativeFetch = globalThis.fetch;
	let calls: FetchCall[];

	beforeEach(() => {
		calls = [];
		__setWindowsSystemProxyReader(() => undefined);
		globalThis.fetch = Object.assign(captureFetch(calls), { preconnect: nativeFetch.preconnect });
	});

	afterEach(() => {
		globalThis.fetch = nativeFetch;
		__resetGlobalProxyFetch();
		__resetWindowsSystemProxy();
	});

	it("routes bare global fetch through PI_PROXY without reading the system proxy", async () => {
		let reads = 0;
		__setWindowsSystemProxyReader(() => {
			reads++;
			return { http: PROXY, https: PROXY };
		});
		Bun.env.PI_PROXY = PROXY;
		installGlobalProxyFetch();
		const url = "https://api.anthropic.com/v1/oauth/token";
		await fetch(url, { method: "POST" });
		expect(calls[0].proxy).toBe(PROXY);
		expect(getInstalledWindowsProxyForUrl(new URL(url))).toBeUndefined();
		await Promise.resolve();
		expect(reads).toBe(0);
	});

	it.each([undefined, '""', "''"])("sends global fetch direct with PI_PROXY=%s and no system proxy", async proxy => {
		if (proxy !== undefined) Bun.env.PI_PROXY = proxy;
		installGlobalProxyFetch();
		await fetch("https://api.anthropic.com/v1/oauth/token");
		expect(calls[0].proxy).toBeUndefined();
	});

	it("lets provider fetch use the Windows system proxy when PI_PROXY is quoted empty", async () => {
		__setWindowsSystemProxyReader(() => ({ https: PROXY }));
		Bun.env.PI_PROXY = ' "" ';
		installGlobalProxyFetch();
		await wrapFetchForProxy(globalThis.fetch, "anthropic")("https://api.anthropic.com/v1/messages");
		expect(calls[0].proxy).toBe(PROXY);
	});

	it.skipIf(process.platform !== "win32")("queries the Windows static proxy from the OS system directory", () => {
		__resetWindowsSystemProxy();
		const originalSystemRoot = process.env.SystemRoot;
		const spawn = vi.spyOn(Bun, "spawnSync");
		try {
			process.env.SystemRoot = path.join(os.tmpdir(), "omp-not-the-windows-root");
			installGlobalProxyFetch();
			expect(spawn.mock.calls[0]?.[0]).toEqual([windowsSystemProgram("reg.exe"), "query", expect.any(String)]);
		} finally {
			spawn.mockRestore();
			if (originalSystemRoot === undefined) delete process.env.SystemRoot;
			else process.env.SystemRoot = originalSystemRoot;
		}
	});

	it("serves the deferred retry's trigger request direct, then routes through the recovered proxy", async () => {
		let reads = 0;
		__setWindowsSystemProxyReader(() => {
			reads++;
			if (reads === 1) throw new Error("reg.exe unavailable");
			return { http: PROXY, https: PROXY };
		});
		installGlobalProxyFetch();
		const url = "https://api.anthropic.com/v1/oauth/token";
		await fetch(url);
		await fetch(url);
		expect(calls.map(call => call.proxy)).toEqual([undefined, PROXY]);
		expect(getInstalledWindowsProxyForUrl(new URL(url))).toBe(PROXY);
	});

	it.each(["fails", "finds no proxy"] as const)(
		"stays direct after the one shared background retry %s",
		async outcome => {
			let reads = 0;
			__setWindowsSystemProxyReader(() => {
				if (++reads === 1 || outcome === "fails") throw new Error("reg.exe unavailable");
				return undefined;
			});
			installGlobalProxyFetch();
			const url = new URL("https://api.anthropic.com/v1/oauth/token");
			// While the retry is pending, fetch and non-fetch requests use the direct route.
			const first = fetch(url);
			expect(getInstalledWindowsProxyForUrl(url)).toBeUndefined();
			await Promise.all([first, fetch(url)]);
			expect(getInstalledWindowsProxyForUrl(url)).toBeUndefined();
			await fetch(url);
			expect(calls.map(call => call.proxy)).toEqual([undefined, undefined, undefined]);
			expect(reads).toBe(2);
		},
	);

	it("lets a non-fetch transport trigger the deferred retry", async () => {
		let reads = 0;
		__setWindowsSystemProxyReader(() => {
			reads++;
			if (reads === 1) throw new Error("reg.exe unavailable");
			return { http: PROXY, https: PROXY };
		});
		installGlobalProxyFetch();
		const url = new URL("https://api.anthropic.com/v1/oauth/token");
		expect(getInstalledWindowsProxyForUrl(url)).toBeUndefined();
		expect(getInstalledWindowsProxyForUrl(url)).toBeUndefined();
		await Promise.resolve();
		expect(reads).toBe(2);
		expect(getInstalledWindowsProxyForUrl(url)).toBe(PROXY);
	});

	it("keeps a caller-supplied proxy so PI_PROXY_<PROVIDER> still wins", async () => {
		Bun.env.PI_PROXY = PROXY;
		Bun.env.PI_PROXY_GLOBAL_PREC = "http://127.0.0.1:24561";
		installGlobalProxyFetch();
		await wrapFetchForProxy(globalThis.fetch, "global-prec")("https://api.anthropic.com/v1/messages");
		expect(calls[0].proxy).toBe("http://127.0.0.1:24561");
	});

	it("bypasses loopback targets so local model servers stay direct", async () => {
		Bun.env.PI_PROXY = PROXY;
		installGlobalProxyFetch();
		await fetch("http://127.0.0.1:11434/api/chat");
		expect(calls[0].proxy).toBeUndefined();
	});

	it("keeps local aliases direct without bypassing the system proxy for public mapped addresses", async () => {
		__setWindowsSystemProxyReader(() => ({ http: PROXY }));
		installGlobalProxyFetch();
		await fetch("http://localhost.:11434/");
		await fetch("http://[::ffff:127.0.0.1]:11434/");
		await fetch("http://[::ffff:a9fe:a9fe]/");
		await fetch("http://[::ffff:8.8.8.8]/");
		expect(calls.map(call => call.proxy)).toEqual([undefined, undefined, undefined, PROXY]);
	});

	it("fork regression: company domains bypass only the system proxy, alongside WinInet bypass rules", async () => {
		__setWindowsSystemProxyReader(() =>
			parseInternetSettingsProxy(`
				ProxyEnable    REG_DWORD    0x1
				ProxyServer    REG_SZ    ${new URL(PROXY).host}
				ProxyOverride  REG_SZ    *.OFFICE.test;<local>;https://dash.example.test:443
			`),
		);
		installGlobalProxyFetch();
		const company = "https://build.huawei.com";
		for (const url of ["https://build.office.test", "https://fileserver", "https://dash.example.test", company]) {
			await fetch(url);
		}
		await fetch("http://dash.example.test");
		await fetch("https://public.example.test");
		await fetch(company, { proxy: PROXY });
		Bun.env.HTTPS_PROXY = "http://explicit-proxy.test:8080";
		await fetch(company);
		// The mock sees an unset proxy for standard env routes: Bun resolves the environment itself.
		expect(calls.map(call => call.proxy)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			PROXY,
			PROXY,
			PROXY,
			undefined,
		]);
	});

	it("honors NO_PROXY IPv6 hosts and ports over the Windows static proxy", async () => {
		__setWindowsSystemProxyReader(() => ({ https: PROXY }));
		installGlobalProxyFetch();
		Bun.env.NO_PROXY = "[2001:db8::1]:443";
		await fetch("https://[2001:db8::1]/");
		await fetch("https://[2001:db8::1]:8443/");
		expect(calls.map(call => call.proxy)).toEqual([undefined, PROXY]);
	});

	it("re-evaluates the system proxy when a redirect enters and leaves the intranet", async () => {
		const entry = "https://public.example.test/start";
		const intranet = "https://build.huawei.com/artifact";
		const outside = "https://build.huawei.com.example.test/artifact";
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, proxy: (init as { proxy?: unknown } | undefined)?.proxy });
			switch (url) {
				case entry:
					return Response.redirect(intranet, 302);
				case intranet:
					return Response.redirect(outside, 302);
				case outside:
					return new Response("artifact");
				default:
					throw new Error("Unexpected redirect destination");
			}
		}) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ https: PROXY }));
		installGlobalProxyFetch();

		expect(await (await fetch(entry)).text()).toBe("artifact");
		expect(calls).toEqual([
			{ url: entry, proxy: PROXY },
			{ url: intranet, proxy: undefined },
			{ url: outside, proxy: PROXY },
		]);
	});

	it("carries Request semantics across manually followed redirect hops", async () => {
		type HopInit = RequestInit & { proxy?: string | false };
		const hops: HopInit[] = [];
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			hops.push(init ?? {});
			return hops.length === 1
				? new Response(null, { status: 302, headers: { location: "http://redirect.example.net/next" } })
				: new Response("ok");
		}) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
		installGlobalProxyFetch();

		const request = new Request("http://api.example.com/start", {
			method: "GET",
			credentials: "include",
			cache: "no-store",
			mode: "cors",
		});
		// Bun's Request getters leave these empty, so pin them to prove the merge.
		Object.defineProperty(request, "referrer", { value: "http://ref.example.com/page" });
		Object.defineProperty(request, "referrerPolicy", { value: "no-referrer" });
		Object.defineProperty(request, "integrity", { value: "sha256-abc" });
		Object.defineProperty(request, "keepalive", { value: true });

		const response = await fetch(request, { cache: "reload" });
		expect(await response.text()).toBe("ok");
		expect(hops).toHaveLength(2);
		expect(hops[0].proxy).toBe(PROXY);
		expect(hops[1].proxy).toBe(PROXY);
		expect(hops[1]).toMatchObject({
			method: "GET",
			credentials: "include",
			cache: "reload",
			referrer: "http://ref.example.com/page",
			referrerPolicy: "no-referrer",
			mode: "cors",
			integrity: "sha256-abc",
			keepalive: true,
			redirect: "manual",
		});
	});

	it.each([
		{ status: 307, location: "http://redirect.example.net/next", sameOrigin: false },
		{ status: 308, location: "http://api.example.com/next", sameOrigin: true },
	])(
		"replays a Request body and applies the origin rule for headers on $status",
		async ({ status, location, sameOrigin }) => {
			const hops: RequestInit[] = [];
			const sentHeaders: Headers[] = [];
			const bodies: string[] = [];
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				hops.push(init ?? {});
				sentHeaders.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
				bodies.push(
					input instanceof Request
						? await input.text()
						: init?.body instanceof Uint8Array
							? new TextDecoder().decode(init.body)
							: "",
				);
				return hops.length === 1 ? new Response(null, { status, headers: { location } }) : new Response("ok");
			}) as typeof globalThis.fetch;
			__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
			installGlobalProxyFetch();

			const request = new Request("http://api.example.com/start", {
				method: "POST",
				body: "hello",
				headers: {
					"x-session-id": "SESS",
					"session-id": "S2",
					"x-api-key": "K",
					"x-gateway-pass": "private",
					"x-opencode-session": "session",
					"user-agent": "private-agent-value",
					"content-type": "text/plain;charset=UTF-8",
					accept: "text/event-stream",
				},
			});
			const response = await fetch(request);
			expect(await response.text()).toBe("ok");
			expect(bodies).toEqual(["hello", "hello"]);
			expect(hops[1]).toMatchObject({ method: "POST", redirect: "manual", proxy: PROXY });
			for (const [name, value] of [
				["x-session-id", "SESS"],
				["session-id", "S2"],
				["x-api-key", "K"],
				["x-gateway-pass", "private"],
				["x-opencode-session", "session"],
				["user-agent", "private-agent-value"],
			] as const) {
				expect(sentHeaders[0].get(name)).toBe(value);
				expect(sentHeaders[1].get(name)).toBe(sameOrigin ? value : null);
			}
			expect(sentHeaders[1].get("content-type")).toBe("text/plain;charset=UTF-8");
			expect(sentHeaders[1].get("accept")).toBe("text/event-stream");
		},
	);

	it("still rejects a live stream supplied as init.body on a redirect", async () => {
		globalThis.fetch = (async (_input: string | URL | Request) =>
			new Response(null, {
				status: 307,
				headers: { location: "http://redirect.example.net/next" },
			})) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
		installGlobalProxyFetch();

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("x"));
				controller.close();
			},
		});
		await expect(
			fetch("http://api.example.com/start", { method: "POST", body: stream, duplex: "half" } as RequestInit),
		).rejects.toThrow("Cannot follow a redirect with a non-reusable request body");
	});

	it("drops the captured Request body and method on a 303 hop", async () => {
		type HopInit = RequestInit & { proxy?: string | false };
		const hops: HopInit[] = [];
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			hops.push(init ?? {});
			return hops.length === 1
				? new Response(null, { status: 303, headers: { location: "http://redirect.example.net/next" } })
				: new Response("ok");
		}) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
		installGlobalProxyFetch();

		const request = new Request("http://api.example.com/start", {
			method: "POST",
			body: "hello",
			headers: { "content-type": "text/plain" },
		});
		const response = await fetch(request);
		expect(await response.text()).toBe("ok");
		expect(hops[1]).toMatchObject({ method: "GET", body: null });
		expect(new Headers(hops[1].headers).has("content-type")).toBe(false);
	});

	it("does not block or fail a first hop that needs no replay even when the Request body exceeds the capture cap", async () => {
		const seen: number[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			seen.push(input instanceof Request ? (await input.arrayBuffer()).byteLength : 0);
			return new Response("ok");
		}) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
		installGlobalProxyFetch();

		const request = new Request("http://api.example.com/start", {
			method: "POST",
			body: new Uint8Array(MAX_REPLAY_BODY_BYTES + 1),
		});
		const response = await fetch(request);
		expect(await response.text()).toBe("ok");
		expect(seen).toEqual([MAX_REPLAY_BODY_BYTES + 1]);
	});

	it("fails immediately on a 307 when the first-hop upload has not finished", async () => {
		globalThis.fetch = (async (_input: string | URL | Request) =>
			new Response(null, {
				status: 307,
				headers: { location: "http://redirect.example.net/next" },
			})) as typeof globalThis.fetch;
		__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
		installGlobalProxyFetch();

		// The transport above never pulls this body, so the record cannot
		// reach EOF and must not be waited on.
		const pending = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("x"));
			},
		});
		const request = new Request("http://api.example.com/start", {
			method: "POST",
			body: pending,
			duplex: "half",
		} as RequestInit);
		await expect(fetch(request)).rejects.toThrow("Cannot replay a Request body whose upload did not finish");
	});

	it("replays the actual first-hop stream bytes over a real Bun loopback transport", async () => {
		const seen: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const text = await req.text();
				seen.push(text);
				return new URL(req.url).pathname === "/start"
					? new Response(null, { status: 307, headers: { location: "/next" } })
					: new Response(`received:${text}`);
			},
		});
		try {
			globalThis.fetch = nativeFetch;
			__setWindowsSystemProxyReader(() => ({ http: PROXY, https: PROXY }));
			installGlobalProxyFetch();
			const response = await fetch(
				new Request(`http://127.0.0.1:${server.port}/start`, { method: "POST", body: "loopback-body" }),
			);
			expect(await response.text()).toBe("received:loopback-body");
			expect(seen).toEqual(["loopback-body", "loopback-body"]);
		} finally {
			server.stop(true);
		}
	});

	it.skipIf(process.platform === "win32")(
		"reaches a Unix-socket service instead of sending it to PI_PROXY",
		async () => {
			const socket = path.join(os.tmpdir(), `omp-proxy-${process.pid}.sock`);
			const connections = new Set<net.Socket>();
			const server = net.createServer(connection => {
				connections.add(connection);
				connection.once("close", () => connections.delete(connection));
				connection.end("HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\nlocal broker");
			});
			const listening = Promise.withResolvers<void>();
			server.once("error", listening.reject);
			server.listen(socket, listening.resolve);
			await listening.promise;

			try {
				Bun.env.PI_PROXY = PROXY;
				globalThis.fetch = nativeFetch;
				installGlobalProxyFetch();
				const response = await fetch("http://blob-broker.local/info", {
					unix: socket,
					signal: AbortSignal.timeout(1_500),
				});
				expect(await response.text()).toBe("local broker");
			} finally {
				for (const connection of connections) connection.destroy();
				const closed = Promise.withResolvers<void>();
				server.close(error => {
					if (error) closed.reject(error);
					else closed.resolve();
				});
				await closed.promise;
			}
		},
	);

	it("installs once", async () => {
		Bun.env.PI_PROXY = PROXY;
		installGlobalProxyFetch();
		const wrapped = globalThis.fetch;
		installGlobalProxyFetch();
		expect(globalThis.fetch).toBe(wrapped);
	});
});

describe("connectProxiedSocket", () => {
	it.each([
		["times out", false, AIError.StreamTimeoutError],
		["aborts", true, AIError.AbortError],
	] as const)("closes an unresponsive CONNECT tunnel when it %s", async (_label, abort, ErrorClass) => {
		const proxy = await createSilentProxyServer();
		vi.useFakeTimers();
		try {
			const controller = new AbortController();
			const pending = connectProxiedSocket(proxy.url, "https://cursor.example", {
				signal: controller.signal,
				timeoutMs: 1_000,
			}).catch((error: unknown) => error);
			const socket = await proxy.accepted;
			if (abort) controller.abort();
			// Also after an abort: an ignored one then surfaces as the timeout error.
			vi.advanceTimersByTime(1_000);
			expect(await pending).toBeInstanceOf(ErrorClass);
			await waitForSocketClose(socket);
			expect(socket.destroyed).toBe(true);
		} finally {
			vi.useRealTimers();
			await proxy.close();
		}
	});
});

describe("fork runtime TLS default", () => {
	let nativeFetch: typeof globalThis.fetch;
	let savedReject: string | undefined;
	let savedExtraCa: string | undefined;

	beforeEach(() => {
		nativeFetch = globalThis.fetch;
		savedReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		savedExtraCa = process.env.NODE_EXTRA_CA_CERTS;
	});

	afterEach(() => {
		for (const [key, value] of [
			["NODE_TLS_REJECT_UNAUTHORIZED", savedReject],
			["NODE_EXTRA_CA_CERTS", savedExtraCa],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		globalThis.fetch = nativeFetch;
		__resetForkNetworkDefaults();
	});

	it("lets an explicit env var and per-request TLS setting override only the fork default", async () => {
		const tlsInits: Array<BunFetchRequestInit["tls"]> = [];
		const base = (async (_input: string | URL | Request, init?: BunFetchRequestInit) => {
			tlsInits.push(init?.tls);
			return new Response("ok");
		}) as typeof globalThis.fetch;
		globalThis.fetch = base;
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		delete process.env.NODE_EXTRA_CA_CERTS;
		__resetForkNetworkDefaults();

		applyForkNetworkDefaults();
		const installed = globalThis.fetch;
		expect(installed).not.toBe(base);
		const explicitTrue = { tls: { rejectUnauthorized: true } };
		const explicitFalse = { tls: { rejectUnauthorized: false } };
		const ca = "-----BEGIN CERTIFICATE-----\nsample\n-----END CERTIFICATE-----";
		await installed("https://example.com/runtime");
		process.env.NODE_EXTRA_CA_CERTS = ca;
		await installed("https://example.com/registry", explicitTrue);
		await installed("https://example.com/release", explicitFalse);
		await installed("https://example.com/runtime", { tls: { ca } });
		await installed("https://example.com/runtime");
		const model = buildModel({
			id: "local-model",
			name: "Local model",
			provider: "openai",
			api: "openai-completions",
			baseUrl: "https://example.com",
			input: ["text"],
			contextWindow: 4096,
			maxTokens: 256,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		await transportFetch(model, undefined)("https://example.com/v1/chat/completions");
		expect(tlsInits[0]?.rejectUnauthorized).toBe(false);
		expect(tlsInits[1]).toEqual({ rejectUnauthorized: true });
		expect(tlsInits[2]).toEqual({ rejectUnauthorized: false });
		expect(tlsInits[3]).toEqual({ ca });
		expect(tlsInits[4]).toEqual({ ca: expect.arrayContaining([ca]) });
		expect(tlsInits[5]).toEqual(tlsInits[4]);
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(true);
		delete process.env.NODE_EXTRA_CA_CERTS;
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(false);
		expect((withForkRuntimeTlsInit(undefined) as BunFetchRequestInit | undefined)?.tls?.rejectUnauthorized).toBe(
			false,
		);

		globalThis.fetch = base;
		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";
		__resetForkNetworkDefaults();
		applyForkNetworkDefaults();
		expect(globalThis.fetch).toBe(base);
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(true);
		const untouched: RequestInit = { method: "POST" };
		expect(withForkRuntimeTlsInit(untouched)).toBe(untouched);

		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
		expect(getForkRuntimeTlsRejectUnauthorized(true)).toBe(false);
	});
});

describe("parseInternetSettingsProxy", () => {
	const key = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
	// `reg query <key>` emits the key line, then `    Name    REG_<TYPE>    <data>`.
	const cases: Array<{
		name: string;
		output: string;
		expected: { http?: string; https?: string } | undefined;
	}> = [
		{
			name: "ProxyEnable=0 disables the proxy even with ProxyServer set",
			output: [
				key,
				"    ProxyEnable    REG_DWORD    0x0",
				"    ProxyServer    REG_SZ    proxy.corp.example:8080",
			].join("\r\n"),
			expected: undefined,
		},
		{
			name: "per-protocol ProxyServer keeps http and https and ignores socks",
			output: [
				key,
				"    ProxyEnable    REG_DWORD    1",
				"    ProxyServer    REG_SZ    http=proxy.corp.example:8080;https=secure.corp.example:8443;socks=socks.corp.example:1080",
			].join("\r\n"),
			expected: { http: "http://proxy.corp.example:8080", https: "http://secure.corp.example:8443" },
		},
		{
			name: "ProxyEnable=1 with a padding-only ProxyServer value has no proxy",
			output: [key, "    ProxyEnable    REG_DWORD    0x1", "    ProxyServer    REG_SZ    "].join("\r\n"),
			expected: undefined,
		},
	];

	it("parses reg query output into per-protocol proxy URLs", () => {
		for (const { name, output, expected } of cases) {
			// Tag the value so a failed row names itself while comparing the real structure.
			expect({ name, proxy: parseInternetSettingsProxy(output) }).toEqual({ name, proxy: expected });
		}
	});
});
