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
const wallClock = Date.now;
const workerToken = process.env.OMP_YELLOW_INSTANCE;
if (workerToken && /^[a-f0-9-]{36}$/.test(workerToken) && scriptIsForwarder()) {
	const clock = path.join(root, "fixed-seal-clock");
	if (fs.existsSync(clock)) {
		const timestamp = fs.readFileSync(clock, "utf8").trim();
		if (!/^\d{13}$/.test(timestamp)) throw new Error("Invalid synthetic worker clock");
		Date.now = () => Number(timestamp);
	}
	// Fault injection is confined to this test's detached process. No host PID is accepted.
	const crash = path.join(root, `crash-${workerToken}`);
	const steadyControl = path.join(root, "virtual-steady-offset");
	let advance = 0;
	const controlsSteadyClock = fs.existsSync(steadyControl);
	if (controlsSteadyClock) {
		const monotonic = performance.now.bind(performance);
		Object.defineProperty(performance, "now", { value: () => monotonic() + advance });
	}
	const watcher = setInterval(() => {
		if (controlsSteadyClock) {
			const value = Number(fs.readFileSync(steadyControl, "utf8"));
			if (Number.isSafeInteger(value) && value >= advance) advance = value;
		}
		if (!fs.existsSync(crash)) return;
		record({ kind: "worker-crash", token: workerToken });
		process.kill(process.pid, "SIGKILL");
	}, 50);
	watcher.unref();
}
if (scriptIsForwarder("stop") && process.env.OMP_E2E_YELLOW_VIRTUAL_STOP === "1") {
	// Keep the product's full retry count while virtualizing the waiter's timer ticks only.
	const sleep = Bun.sleep;
	Bun.sleep = value => sleep(value === 200 ? 0 : value);
}

function scriptIsForwarder(action = "start") {
	return process.argv[1]?.endsWith("cli.ts") && process.argv[2] === "yellow-welink" && process.argv[3] === action;
}

const chatClock = path.join(root, "virtual-chat-clock");
if (process.argv[1]?.endsWith("cli.ts") && process.argv.includes("--yellow-welink") && fs.existsSync(chatClock)) {
	let now = wallClock();
	const sample = () => {
		const value = fs.readFileSync(chatClock, "utf8").trim();
		if (!/^\d{13}$/.test(value) || Number(value) === now) return;
		now = Number(value);
		record({ kind: "chat-clock", at: now });
	};
	sample();
	Date.now = () => now;
	setInterval(sample, 50).unref();
}

let delayedImage: number | bigint | undefined;
const readFile = Bun.file;
Bun.file = ((...args: unknown[]) => {
	const file = Reflect.apply(readFile, Bun, args) as Bun.BunFile;
	const name = args[0];
	if (typeof name !== "string" || !underRoot(name) || !/^e2e-(?:steer|retry)\.png$/.test(path.basename(name)))
		return file;
	const bytes = file.bytes.bind(file);
	Object.defineProperty(file, "bytes", {
		value: async () => {
			const attachment = path.basename(name);
			record({ kind: "attachment-read", name: attachment, at: wallClock() });
			const data = await bytes();
			if (attachment === "e2e-steer.png") delayedImage = Bun.hash(data);
			return data;
		},
	});
	return file;
}) as typeof Bun.file;

// Delay only the bytes of a marked synthetic image at the runtime codec,
// after WeLink has selected a busy/idle route and while admission awaits normalization.
Bun.Image = new Proxy(Bun.Image, {
	construct(target, args, newTarget) {
		const image = Reflect.construct(target, args, newTarget) as Bun.Image;
		const [input] = args;
		if (delayedImage === undefined || !(input instanceof Uint8Array) || Bun.hash(input) !== delayedImage)
			return image;
		const metadata = image.metadata.bind(image);
		Object.defineProperty(image, "metadata", {
			value: async () => {
				const release = path.join(root, "release-steer-image");
				if (!fs.existsSync(release)) {
					record({ kind: "attachment-codec", at: wallClock() });
					const deadline = wallClock() + 10000;
					while (!fs.existsSync(release)) {
						if (wallClock() >= deadline) throw new Error("Synthetic image codec was not released");
						await Bun.sleep(25);
					}
				}
				return metadata();
			},
		});
		return image;
	},
});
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
		sqlite3_exec: (...args: unknown[]) => number;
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
			sqlite3_exec(db: unknown, sql: Buffer, ...args: unknown[]) {
				const query = sql.toString().split("\0", 1)[0];
				if (query.includes(" AND RECORD_ID IN (")) {
					const interrupted = fs.existsSync(path.join(root, "interrupt-history")) && /\b102\b/.test(query);
					record({ kind: "message-read", query, interrupted });
					if (interrupted) return 10; // SQLITE_IOERR from the mock client
				}
				return api.sqlite3_exec(db, sql, ...args);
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
