// Bun preload for the CLI child: replace external OS/transport boundaries, not OMP policy.
import * as os from "node:os";
import * as path from "node:path";
import * as module from "node:module";

const env = process.env;
const origins: Record<string, string> = JSON.parse(env.OMP_E2E_NETWORK_ORIGINS ?? "{}");
const nativeFetch = globalThis.fetch;
const nativeSpawnSync = Bun.spawnSync;
const registry = env.OMP_E2E_NETWORK_PROXY;

// Feed reg.exe output to the existing parser without reading or changing the user's registry.
Bun.spawnSync = ((...args: unknown[]) => {
	const command = args[0];
	if (
		Array.isArray(command) &&
		path.basename(String(command[0])).toLowerCase() === "reg.exe" &&
		command[1] === "query" &&
		/\\Internet Settings$/i.test(String(command[2]))
	) {
		const output = registry
			? `    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    ${registry}\r\n`
			: "    ProxyEnable    REG_DWORD    0x0\r\n";
		return { exitCode: 0, stdout: Buffer.from(output) };
	}
	return Reflect.apply(nativeSpawnSync, Bun, args);
}) as typeof Bun.spawnSync;

if (env.OMP_E2E_NETWORK_UNSET_OFFLINE === "1") delete env.OMP_OFFLINE;
if (env.OMP_E2E_NETWORK_LOCAL_ACCOUNT === "1") {
	// The real usage reporter obtains the home and login name from the OS, not HOME.
	const nodeOs = module.createRequire(import.meta.url)("node:os") as { userInfo: typeof os.userInfo };
	nodeOs.userInfo = (() => ({
		username: "test",
		homedir: env.USERPROFILE ?? env.HOME!,
		uid: -1,
		gid: -1,
		shell: null,
	})) as typeof os.userInfo;
	module.syncBuiltinESMExports();
	if (os.userInfo().username !== "test") throw new Error("Could not isolate the usage reporter's OS identity");
}

function target(url: URL): URL {
	const destination = origins[url.origin];
	if (!destination) throw new Error(`Unexpected network request in fixture: ${url.origin}${url.pathname}`);
	const result = new URL(destination);
	result.pathname = url.pathname;
	result.search = url.search;
	if (result.hostname !== "127.0.0.1") throw new Error("Network fixture destination is not loopback");
	return result;
}

const loopbackFetch = async (input: string | URL | Request, init?: BunFetchRequestInit): Promise<Response> => {
	const original = new URL(input instanceof Request ? input.url : input);
	const destination = target(original);
	const proxy = init?.proxy;
	const address = proxy && typeof proxy === "object" && !(proxy instanceof URL) ? proxy.url : proxy;
	const proxyUrl = address ? new URL(address) : undefined;
	if (
		proxyUrl &&
		(proxyUrl.hostname !== "127.0.0.1" ||
			![registry, env.PI_PROXY].some(allowed => allowed && new URL(allowed).href === proxyUrl.href))
	) {
		throw new Error("Unexpected proxy in network fixture");
	}
	// Never let automatic redirects escape the allowlist, even when the product
	// intentionally delegates redirect following to Bun. For a mapped URL, retain
	// its logical authority in the mock receiver's Host header.
	const method = init?.method ?? (input instanceof Request ? input.method : "GET");
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
	if (destination.origin !== original.origin) headers.set("host", original.host);
	const body = init?.body === undefined && input instanceof Request ? input.body : init?.body;
	// The proxy receiver does not forward: observe the routing decision without
	// connecting to the DNS name represented by the logical URL.
	const receiver = proxyUrl ? new URL(destination.pathname + destination.search, proxyUrl) : destination;
	const response = await nativeFetch(receiver, {
		...init,
		method,
		headers,
		body,
		proxy: false,
		signal: init?.signal === undefined && input instanceof Request ? input.signal : init?.signal,
		redirect: "manual",
	});
	const location = response.headers.get("location");
	if (location && [301, 302, 303, 307, 308].includes(response.status)) {
		// Redirect cases below exercise OMP's manual wrapper. No other fixture may
		// silently take a different path from native follow mode.
		target(new URL(location, original));
		if ((init?.redirect ?? (input instanceof Request ? input.redirect : "follow")) === "follow") {
			throw new Error("Unexpected automatic redirect in network fixture");
		}
	}
	return response;
};
Object.defineProperty(globalThis, "fetch", { value: loopbackFetch, configurable: true, writable: true });
