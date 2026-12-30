import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { mock } from "bun:test";
import * as ffi from "bun:ffi";

// Stand-ins for external boundaries only. The product still owns the worker,
// machine mutexes, SQL, session, archives, polling, and acknowledgement logic.
const fixtureRoot = process.env.OMP_E2E_YELLOW_ROOT;
if (!fixtureRoot || !path.isAbsolute(fixtureRoot)) throw new Error("Missing isolated WeLink fixture root");
const root = fixtureRoot;
const underRoot = (file: string | undefined) => {
	if (!file || !path.isAbsolute(file)) return false;
	const relative = path.relative(root, file);
	return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
for (const location of [
	os.homedir(),
	process.env.APPDATA,
	process.env.LOCALAPPDATA,
	process.env.ProgramFiles,
	process.env["ProgramFiles(x86)"],
	process.env.OMP_CONFIG_ROOT,
]) {
	if (!underRoot(location)) throw new Error("Refusing a WeLink fixture outside its isolated root");
}

const record = (event: Record<string, unknown>) => {
	fs.appendFileSync(path.join(root, "boundary.jsonl"), JSON.stringify(event) + "\n");
};
const realOpen = ffi.dlopen;
function open<Fns extends Record<string, ffi.FFIFunction>>(
	file: string | Bun.BunFile | URL,
	exports: Fns,
): ffi.Library<Fns> {
	const filename = file instanceof URL ? fileURLToPath(file) : typeof file === "string" ? file : file.name;
	if (!filename || path.basename(filename).toLowerCase() !== "wxsqlite.dll") return realOpen(file, exports);
	if (!underRoot(filename)) throw new Error("Refusing a real WeLink DLL");
	record({ kind: "dll" });
	const { sqlite3_key: _key, ...symbols } = exports;
	// Use the operating system's plain SQLite DLL only for this synthetic history DB.
	const library = realOpen(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "winsqlite3.dll"), symbols);
	const api = library.symbols as unknown as {
		sqlite3_open_v2: (...args: unknown[]) => number;
	};
	return {
		close: () => library.close(),
		symbols: {
			...api,
			sqlite3_open_v2(file: Buffer, slot: BigUint64Array, flags: number, vfs: unknown) {
				const pathname = file.toString().split("\0", 1)[0];
				if (!underRoot(pathname) || flags !== 1) throw new Error("Refusing a non-fixture or writable history DB");
				record({ kind: "db", name: path.relative(root, pathname) });
				return api.sqlite3_open_v2(file, slot, flags, vfs);
			},
			sqlite3_key(_db: unknown, key: Buffer, length: number) {
				return key.subarray(0, length).toString() === "synthetic-e2e-key" ? 0 : 1;
			},
		},
	} as unknown as ffi.Library<Fns>;
}
const fixtureFfi = { ...ffi, dlopen: open };
mock.module("bun:ffi", () => fixtureFfi);

const originalSpawn = Bun.spawn;
const external = path.join(import.meta.dir, "mock-client.ts");
type SpawnOptions = { env?: Record<string, string> };
Bun.spawn = ((first: string[] | (SpawnOptions & { cmd: string[] }), second?: SpawnOptions) => {
	const cmd = Array.isArray(first) ? first : first.cmd;
	const options = Array.isArray(first) ? second : first;
	const name = path.basename(cmd[0]).toLowerCase();
	const role =
		name === "tasklist.exe" && cmd.slice(1).includes("IMAGENAME eq WeLinkPC.exe")
			? "client"
			: name === "greenetransclienttool.exe"
				? "upload"
				: name === "welink-cli.exe"
					? "reply"
					: undefined;
	if (!role) {
		const env = options?.env;
		if (env?.OMP_YELLOW_INSTANCE) {
			if (env.BUN_OPTIONS !== process.env.BUN_OPTIONS || env.OMP_E2E_YELLOW_ROOT !== root)
				throw new Error("Refusing to launch an unisolated WeLink worker");
			record({ kind: "worker", token: env.OMP_YELLOW_INSTANCE });
		}
		return Reflect.apply(originalSpawn, Bun, Array.isArray(first) ? [first, second] : [first]);
	}
	if (role !== "client" && !underRoot(cmd[0])) throw new Error("Refusing a real send/upload executable");
	const env = options?.env;
	if (env?.OMP_E2E_YELLOW_ROOT !== root) throw new Error("Refusing an unisolated external mock process");
	const childEnv = { ...env };
	delete childEnv.BUN_OPTIONS;
	const replacement = [process.execPath, external, role, ...cmd.slice(1)];
	return Reflect.apply(originalSpawn, Bun, [{ ...options, cmd: replacement, env: childEnv }]);
}) as typeof Bun.spawn;

// ConPTY's native launcher may normalize Path separately from the other env keys.
const fixtureBin = path.join(root, "bin");
process.env.PATH = [
	fixtureBin,
	path.dirname(process.execPath),
	path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
].join(path.delimiter);
process.env.PATHEXT = ".EXE;.CMD;.BAT;.COM";
const findExecutable = Bun.which;
Bun.which = (name, options) => {
	const result = findExecutable(name, options);
	if (/^welink-cli(?:\.exe)?$/.test(name)) {
		if (result && !underRoot(result)) throw new Error("Refusing to discover a real WeLink executable");
		record({
			kind: "reply-discovery",
			search: (options?.PATH ?? process.env.PATH ?? "").split(path.delimiter).some(underRoot)
				? "isolated"
				: "missing",
			fixtureExists: fs.existsSync(path.join(fixtureBin, "welink-cli.exe")),
			match: result ? "fixture" : "not-found",
		});
	}
	return result;
};
const fetchNetwork = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: Request | string | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin !== process.env.OMP_E2E_YELLOW_MODEL) {
			record({ kind: "blocked-network" });
			return Promise.reject(new Error("WeLink fixture blocked a non-fixture network request"));
		}
		return fetchNetwork(input, init);
	},
	{ preconnect() {} },
);
Reflect.set(globalThis, Symbol.for("omp.e2e.yellow-client-preload"), true);
record({ kind: "preload" });
