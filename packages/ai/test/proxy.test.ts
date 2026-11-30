import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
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
	getProxyForProvider,
	getProxyForUrl,
	installGlobalProxyFetch,
	isLocalOrMetadataHost,
	parseInternetSettingsProxy,
	shouldBypassProxy,
	withForkRuntimeTlsInit,
	wrapFetchForProxy,
} from "@oh-my-pi/pi-ai/utils/proxy";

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
const isProxyEnvKey = (k: string): boolean =>
	k.startsWith("PI_PROXY") ||
	k === "HTTP_PROXY" ||
	k === "http_proxy" ||
	k === "HTTPS_PROXY" ||
	k === "https_proxy" ||
	k === "ALL_PROXY" ||
	k === "all_proxy" ||
	k === "NO_PROXY" ||
	k === "no_proxy";

// Standard proxy variables set at runtime can be readable but hidden from Bun.env
// enumeration, so the sweep must name them explicitly instead of relying on for..in.
const HIDDEN_PROXY_KEYS = [
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
];

function proxyEnvKeys(): Set<string> {
	const keys = new Set(HIDDEN_PROXY_KEYS);
	for (const key in Bun.env) {
		if (isProxyEnvKey(key)) keys.add(key);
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
	it("reads the provider-specific PI_PROXY_<PROVIDER> variable", () => {
		Bun.env.PI_PROXY_SAKANA = PROXY;
		expect(getProxyForProvider("sakana")).toBe(PROXY);
	});

	it("normalizes hyphenated provider ids to underscores", () => {
		Bun.env.PI_PROXY_GITHUB_COPILOT = PROXY;
		expect(getProxyForProvider("github-copilot")).toBe(PROXY);
	});

	it("falls back to the generic PI_PROXY when no provider-specific var is set", () => {
		Bun.env.PI_PROXY = PROXY;
		expect(getProxyForProvider("prov-fallback")).toBe(PROXY);
	});

	it("prefers the provider-specific var over the generic fallback", () => {
		Bun.env.PI_PROXY = "http://fallback:1";
		Bun.env.PI_PROXY_PREC_PROV = PROXY;
		expect(getProxyForProvider("prec-prov")).toBe(PROXY);
	});

	it("returns undefined when neither var is set", () => {
		expect(getProxyForProvider("none-prov")).toBeUndefined();
	});
});

describe("getProxyForUrl", () => {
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

describe("isLocalOrMetadataHost / shouldBypassProxy hard-coded ranges", () => {
	const bypassed = [
		"localhost",
		"app.localhost",
		"127.5.5.5",
		"10.1.2.3",
		"192.168.1.1",
		"172.16.0.1",
		"172.31.255.255",
		"169.254.169.254", // EC2 IMDS
		"169.254.170.2", // ECS task credentials
		"metadata.google.internal",
	];
	for (const host of bypassed) {
		it(`bypasses ${host}`, () => {
			expect(isLocalOrMetadataHost(host)).toBe(true);
			expect(shouldBypassProxy(new URL(`http://${host}/x`))).toBe(true);
		});
	}

	// IPv6 hosts need bracket form inside a URL.
	const bypassedV6 = ["::1", "fd00:ec2::254", "fe80::1"];
	for (const host of bypassedV6) {
		it(`bypasses [${host}]`, () => {
			expect(isLocalOrMetadataHost(host)).toBe(true);
			expect(shouldBypassProxy(new URL(`http://[${host}]/x`))).toBe(true);
		});
	}

	const proxied = [
		"api.sakana.ai",
		"172.15.0.1", // just below the 172.16/12 block
		"172.32.0.1", // just above the 172.16/12 block
		"11.0.0.1", // not RFC1918
	];
	for (const host of proxied) {
		it(`does not bypass ${host}`, () => {
			expect(isLocalOrMetadataHost(host)).toBe(false);
			expect(shouldBypassProxy(new URL(`https://${host}/x`))).toBe(false);
		});
	}
});

describe("shouldBypassProxy NO_PROXY rules", () => {
	it("matches an exact host", () => {
		Bun.env.NO_PROXY = "api.sakana.ai";
		expect(shouldBypassProxy(new URL("https://api.sakana.ai/v1"))).toBe(true);
		expect(shouldBypassProxy(new URL("https://api.openai.com/v1"))).toBe(false);
	});

	it("matches a leading-dot suffix and the bare domain", () => {
		Bun.env.NO_PROXY = ".sakana.ai";
		expect(shouldBypassProxy(new URL("https://api.sakana.ai/v1"))).toBe(true);
		expect(shouldBypassProxy(new URL("https://sakana.ai/v1"))).toBe(true);
	});

	it("treats a bare domain as a suffix for subdomains", () => {
		Bun.env.NO_PROXY = "sakana.ai";
		expect(shouldBypassProxy(new URL("https://api.sakana.ai/v1"))).toBe(true);
	});

	it("bypasses everything for the wildcard rule", () => {
		Bun.env.NO_PROXY = "*";
		expect(shouldBypassProxy(new URL("https://api.openai.com/v1"))).toBe(true);
	});

	it("honors a port qualifier on the rule", () => {
		Bun.env.NO_PROXY = "api.sakana.ai:8080";
		// Target is https (port 443) → port mismatch → not bypassed.
		expect(shouldBypassProxy(new URL("https://api.sakana.ai/v1"))).toBe(false);
		expect(shouldBypassProxy(new URL("http://api.sakana.ai:8080/v1"))).toBe(true);
	});

	it("uses port 443 for secure websocket targets", () => {
		Bun.env.NO_PROXY = "api.sakana.ai:443";
		expect(shouldBypassProxy(new URL("wss://api.sakana.ai/v1"))).toBe(true);
	});
});

describe("wrapFetchForProxy", () => {
	function makeCapture(): { fetch: FetchImpl; calls: Array<{ url: string; proxy: unknown }> } {
		const calls: Array<{ url: string; proxy: unknown }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : input.toString();
			calls.push({ url, proxy: (init as { proxy?: unknown } | undefined)?.proxy });
			return new Response("ok");
		};
		return { fetch, calls };
	}

	it("injects init.proxy for a proxied host when configured", async () => {
		Bun.env.PI_PROXY_WRAP_INJECT = PROXY;
		const { fetch, calls } = makeCapture();
		await wrapFetchForProxy(fetch, "wrap-inject")("https://api.sakana.ai/v1/responses");
		expect(calls).toHaveLength(1);
		expect(calls[0].proxy).toBe(PROXY);
	});

	it("does not inject a proxy for a bypassed (loopback) host", async () => {
		Bun.env.PI_PROXY_WRAP_BYPASS = PROXY;
		const { fetch, calls } = makeCapture();
		await wrapFetchForProxy(fetch, "wrap-bypass")("http://127.0.0.1:11434/api/chat");
		expect(calls[0].proxy).toBeUndefined();
	});

	it("does not route one provider's request through another provider's proxy", async () => {
		Bun.env.PI_PROXY_SAKANA = PROXY;
		const { fetch, calls } = makeCapture();
		await wrapFetchForProxy(fetch, "wrap-other")("https://api.openai.com/v1");
		expect(calls[0].proxy).toBeUndefined();
	});

	it("passes through an unparseable URL without throwing", async () => {
		Bun.env.PI_PROXY_WRAP_BADURL = PROXY;
		const { fetch, calls } = makeCapture();
		await wrapFetchForProxy(fetch, "wrap-badurl")("not a url");
		expect(calls).toHaveLength(1);
		expect(calls[0].proxy).toBeUndefined();
	});
});

describe("installGlobalProxyFetch", () => {
	const nativeFetch = globalThis.fetch;
	let calls: Array<{ url: string; proxy: unknown }>;

	beforeEach(() => {
		calls = [];
		__setWindowsSystemProxyReader(() => undefined);
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({
				url: input instanceof Request ? input.url : String(input),
				proxy: (init as { proxy?: unknown } | undefined)?.proxy,
			});
			return new Response("ok");
		}) as typeof globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = nativeFetch;
		__resetGlobalProxyFetch();
		__resetWindowsSystemProxy();
	});

	it("routes bare global fetch through PI_PROXY", async () => {
		Bun.env.PI_PROXY = PROXY;
		installGlobalProxyFetch();
		await fetch("https://api.anthropic.com/v1/oauth/token", { method: "POST" });
		expect(calls[0].proxy).toBe(PROXY);
	});

	it("leaves global fetch untouched without an application or system proxy", async () => {
		const before = globalThis.fetch;
		installGlobalProxyFetch();
		expect(globalThis.fetch).toBe(before);
		await fetch("https://api.anthropic.com/v1/oauth/token");
		expect(calls[0].proxy).toBeUndefined();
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
	it("times out and closes a proxy tunnel that never sends a CONNECT response", async () => {
		const proxy = await createSilentProxyServer();
		try {
			const result = await connectProxiedSocket(proxy.url, "https://cursor.example", { timeoutMs: 20 }).then(
				() => "resolved",
				error => error,
			);

			expect(result).toBeInstanceOf(AIError.StreamTimeoutError);
			const socket = await proxy.accepted;
			await waitForSocketClose(socket);
			expect(socket.destroyed).toBe(true);
		} finally {
			await proxy.close();
		}
	});

	it("aborts and closes an in-progress proxy tunnel when the caller aborts", async () => {
		const proxy = await createSilentProxyServer();
		try {
			const controller = new AbortController();
			const pending = connectProxiedSocket(proxy.url, "https://cursor.example", {
				signal: controller.signal,
				timeoutMs: 1_000,
			}).then(
				() => "resolved",
				error => error,
			);
			const socket = await proxy.accepted;

			controller.abort();
			const result = await pending;

			expect(result).toBeInstanceOf(AIError.AbortError);
			await waitForSocketClose(socket);
			expect(socket.destroyed).toBe(true);
		} finally {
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
		const tlsInits: Array<{ rejectUnauthorized?: boolean } | undefined> = [];
		const base = (async (_input: string | URL | Request, init?: RequestInit) => {
			tlsInits.push((init as (RequestInit & { tls?: { rejectUnauthorized?: boolean } }) | undefined)?.tls);
			return new Response("ok");
		}) as typeof globalThis.fetch;
		globalThis.fetch = base;
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		__resetForkNetworkDefaults();

		applyForkNetworkDefaults();
		const installed = globalThis.fetch;
		expect(installed).not.toBe(base);
		const explicitTrue = { tls: { rejectUnauthorized: true } };
		await installed("https://example.com/runtime");
		await installed("https://example.com/release", explicitTrue as RequestInit);
		expect(tlsInits[0]?.rejectUnauthorized).toBe(false);
		expect(tlsInits[1]).toBe(explicitTrue.tls);
		expect(tlsInits[1]?.rejectUnauthorized).toBe(true);
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(false);
		expect(
			(withForkRuntimeTlsInit(undefined) as { tls?: { rejectUnauthorized?: boolean } } | undefined)?.tls
				?.rejectUnauthorized,
		).toBe(false);

		globalThis.fetch = base;
		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";
		__resetForkNetworkDefaults();
		applyForkNetworkDefaults();
		expect(globalThis.fetch).toBe(base);
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(true);
		const untouched: RequestInit = { method: "POST" };
		expect(withForkRuntimeTlsInit(untouched)).toBe(untouched);

		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
		expect(getForkRuntimeTlsRejectUnauthorized()).toBe(false);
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
			name: "bare ProxyServer applies to both http and https",
			output: [
				key,
				"    ProxyEnable    REG_DWORD    0x1",
				"    ProxyServer    REG_SZ    proxy.corp.example:8080",
			].join("\r\n"),
			expected: { http: "http://proxy.corp.example:8080", https: "http://proxy.corp.example:8080" },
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
			name: "ProxyEnable=1 without a ProxyServer value has no proxy",
			output: [key, "    ProxyEnable    REG_DWORD    0x1"].join("\r\n"),
			expected: undefined,
		},
		{
			name: "ProxyEnable=1 with an empty ProxyServer value has no proxy",
			output: [key, "    ProxyEnable    REG_DWORD    0x1", "    ProxyServer    REG_SZ"].join("\r\n"),
			expected: undefined,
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
