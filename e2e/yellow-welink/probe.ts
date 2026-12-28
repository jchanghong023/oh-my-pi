import * as path from "node:path";
import { dlopen, ptr, read, type Pointer } from "bun:ffi";

const root = process.env.OMP_E2E_YELLOW_ROOT;
if (!root || !Reflect.get(globalThis, Symbol.for("omp.e2e.yellow-client-preload")))
	throw new Error("Mock client preload was not installed");
const dll = path.join(process.env.ProgramFiles!, "WeLink_Desktop", "wxsqlite.dll");
const library = dlopen(dll, {
	sqlite3_open_v2: { args: ["ptr", "ptr", "int", "ptr"], returns: "int" },
	sqlite3_key: { args: ["ptr", "ptr", "int"], returns: "int" },
	sqlite3_exec: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "int" },
	sqlite3_close: { args: ["ptr"], returns: "int" },
});
try {
	const file = path.join(process.env.APPDATA!, "WeLink_Desktop", "appdata", "IM", "synthetic-user", "history.db");
	const slot = new BigUint64Array(1);
	const api = library.symbols;
	const rc = api.sqlite3_open_v2(Buffer.from(file + "\0"), slot, 1, null);
	const db = read.ptr(ptr(slot)) as Pointer;
	try {
		const key = Buffer.from("synthetic-e2e-key");
		if (
			rc ||
			!db ||
			api.sqlite3_key(db, key, key.length) ||
			api.sqlite3_exec(db, Buffer.from("SELECT count(*) FROM RecordTab\0"), null, null, null)
		)
			throw new Error("Cannot read mock client's temporary SQL history");
	} finally {
		if (db) api.sqlite3_close(db);
	}
} finally {
	library.close();
}
const env = Object.fromEntries(
	Object.entries(process.env).filter((row): row is [string, string] => typeof row[1] === "string"),
);
const probe = Bun.spawn(
	[
		path.join(env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe"),
		"/FI",
		"IMAGENAME eq WeLinkPC.exe",
		"/FO",
		"CSV",
		"/NH",
	],
	{ env, stdout: "pipe" },
);
if (!(await probe.stdout.text()).includes('"WeLinkPC.exe","4242"') || (await probe.exited) !== 0)
	throw new Error("Cannot route to the mock WeLink process");
console.log("mock process 4242 safe");
