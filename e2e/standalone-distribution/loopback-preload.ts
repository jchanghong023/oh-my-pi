import * as fs from "node:fs";
import * as path from "node:path";

// This file runs only inside this suite's CLI subprocess, before the product
// entry point. Keep all fetches on loopback, including unexpected fallback URLs.
const input = JSON.parse(process.env.OMP_E2E_DISTRIBUTION_ENV ?? "null") as Record<string, string> | null;
if (!input?.OMP_CONFIG_ROOT) throw new Error("The distribution fixture requires a private child environment");
const cleanEnv = input;
// The ConPTY host may inherit Windows settings which were not in its JS
// environment (including a real update-source override or credentials).
for (const key of Object.keys(process.env)) {
	if (key !== "OMP_E2E_DISTRIBUTION_ENV" && !Object.hasOwn(cleanEnv, key)) delete process.env[key];
}
Object.assign(process.env, cleanEnv);

const transport = globalThis.fetch;
const endpoint = new URL(cleanEnv.OMP_E2E_DISTRIBUTION_TRANSPORT);
if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port) {
	throw new Error("The distribution fixture requires an isolated loopback transport");
}

const expectedImage = cleanEnv.OMP_E2E_UPDATE_TARGET;
if (cleanEnv.PI_COMPILED) throw new Error("The distribution fixture must run the source CLI");
process.env.PATH = expectedImage ? path.dirname(expectedImage) : (cleanEnv.OMP_E2E_GIT_PATH ?? process.cwd());
const nativeImage = expectedImage ? fs.realpathSync.native(expectedImage).toLowerCase() : null;
const originalWhich = Bun.which;
Bun.which = (command, options) => {
	const resolved = originalWhich(command, options);
	if (
		command.toLowerCase() === "omp" &&
		(resolved ? fs.realpathSync.native(resolved).toLowerCase() : null) !== nativeImage
	) {
		throw new Error("OMP does not resolve to the isolated distribution fixture");
	}
	return resolved;
};
Bun.which("omp", { PATH: process.env.PATH });

const requestThroughFixture: typeof fetch = Object.assign(
	async (input: string | URL | Request, init?: BunFetchRequestInit) => {
		const original = new URL(input instanceof Request ? input.url : input);
		const headers = new Headers();
		headers.set("x-fixture-original-url", original.href);
		headers.set("x-fixture-original-method", init?.method ?? (input instanceof Request ? input.method : "GET"));
		headers.set("x-fixture-original-redirect", init?.redirect ?? "default");
		if (init?.proxy === false) headers.set("x-fixture-proxy-disabled", "true");
		if (typeof init?.proxy === "string") headers.set("x-fixture-proxy-url", init.proxy);
		const originalHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const accept = originalHeaders.get("accept");
		if (accept) headers.set("x-fixture-original-accept", accept);
		return transport(endpoint, {
			headers,
			redirect: "manual",
			proxy: false,
			signal: init?.signal,
			timeout: init?.timeout,
		});
	},
	{
		preconnect: () => {
			throw new Error("Direct connections are disabled in this fixture");
		},
	},
);
globalThis.fetch = requestThroughFixture;

const proxyPeer = path.join(import.meta.dir, "windows-proxy-peer.ts");
function proxyProbe(command: unknown, args: readonly string[]): string[] | undefined {
	if (typeof command !== "string") return;
	const program = path.basename(command).toLowerCase();
	const registry = program === "reg.exe" || program === "reg";
	if (registry && args[0]?.toLowerCase() !== "query") {
		throw new Error("Registry writes are disabled in the distribution fixture");
	}
	const kind =
		registry && /\\internet settings$/i.test(args[1] ?? "")
			? "static"
			: program === "powershell.exe" && args.some(arg => arg.includes("GetSystemWebProxy"))
				? "automatic"
				: undefined;
	if (!kind) return;
	const ledger = cleanEnv.OMP_E2E_WINDOWS_PROXY_LEDGER;
	if (!ledger) throw new Error("Real Windows proxy settings are disabled in the distribution fixture");
	return [process.execPath, "--no-env-file", proxyPeer, kind, ledger, cleanEnv.OMP_E2E_WINDOWS_PROXY_ANSWER ?? ""];
}

Bun.spawnSync = new Proxy(Bun.spawnSync, {
	apply(spawn, receiver, [command, options]) {
		const argv: string[] | undefined = Array.isArray(command) ? command : command?.cmd;
		const replacement = argv && proxyProbe(argv[0], argv.slice(1));
		if (replacement) {
			return Reflect.apply(
				spawn,
				receiver,
				Array.isArray(command) ? [replacement, options] : [{ ...command, cmd: replacement }],
			);
		}
		return Reflect.apply(spawn, receiver, options === undefined ? [command] : [command, options]);
	},
});

// Keep real process enumeration and real termination, but authorize an OS
// termination only for the explicitly owned fixture image and PID.
let denyFirstStop = cleanEnv.OMP_E2E_FAIL_FIRST_STOP === "1";
Bun.spawn = new Proxy(Bun.spawn, {
	apply(spawn, receiver, [command, options]) {
		const argv: string[] | undefined = Array.isArray(command) ? command : command?.cmd;
		const replacement = argv && proxyProbe(argv[0], argv.slice(1));
		if (replacement) {
			return Reflect.apply(
				spawn,
				receiver,
				Array.isArray(command) ? [replacement, options] : [{ ...command, cmd: replacement }],
			);
		}
		const env = Array.isArray(command) ? options?.env : command?.env;
		if ("OMP_UPDATE_PROCESS_ID" in (env ?? {})) {
			const pid = process.env.OMP_E2E_ALLOWED_STOP_PID;
			const image = process.env.OMP_E2E_ALLOWED_STOP_IMAGE;
			if (
				!pid ||
				!image ||
				env.OMP_UPDATE_PROCESS_ID !== pid ||
				env.OMP_UPDATE_PROCESS_PATH?.toLowerCase() !== image.toLowerCase()
			) {
				throw new Error("Refusing to stop a process not owned by the distribution fixture");
			}
			if (denyFirstStop) {
				denyFirstStop = false;
				throw new Error("fixture process termination denied");
			}
		}
		return Reflect.apply(spawn, receiver, options === undefined ? [command] : [command, options]);
	},
});
