import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { isFileLockHeld } from "@oh-my-pi/pi-utils/file-lock";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";
import type { Context } from "../helpers/suite";

export const yellowGroup = "0002258844221169783544";
export const redGroup = "7812";
const key = "synthetic-e2e-key";
const stamp = new Date(2026, 0, 5, 10, 20, 30).getTime();
export interface BoundaryEvent {
	kind: string;
	group?: string;
	text?: string;
	keyPresent?: boolean;
	name?: string;
	copy?: string;
	query?: string;
	interrupted?: boolean;
	token?: string;
	at?: number;
}
export interface HistoryRow {
	id: number;
	group: string;
	name: string;
	text: string;
	files?: string;
}
export function fileList(name: string, file?: string, md5?: string) {
	return Buffer.from(JSON.stringify([{ file_name: name, file_path: file, file_md5: md5 }])).toString("base64");
}

export async function forwardingClient(t: Context, instance?: string) {
	const fixture = await client(t, instance);
	// The startup probe needs a valid Windows image; uploads still go through the mock.
	await fs.copyFile(windowsSystemProgram("where.exe"), fixture.upload);
	return fixture;
}

export async function client(t: Context, instance = "owner") {
	if (process.platform !== "win32" || process.arch !== "x64" || Number(os.release().split(".")[2]) < 22000)
		t.block("WeLink 验收要求 Windows 11 x64");
	const root = path.join(t.dir, instance);
	const home = path.join(root, "home");
	const app = path.join(home, "AppData", "Roaming");
	const local = path.join(home, "AppData", "Local");
	const account = path.join(app, "WeLink_Desktop", "appdata", "IM", "synthetic-user");
	const programs = path.join(root, "programs");
	const dll = path.join(programs, "WeLink_Desktop", "wxsqlite.dll");
	const upload = path.join(programs, "GreeneTransClient", "GreeneTransClientTool.exe");
	const bin = path.join(root, "bin");
	const reply = path.join(bin, "welink-cli.exe");
	const log = path.join(app, "GreeneTrans", "log.txt");
	const state = path.join(local, "omp", "yellow-welink");
	for (const folder of [account, path.dirname(dll), path.dirname(upload), bin, path.dirname(log), local])
		await fs.mkdir(folder, { recursive: true });
	for (const file of [dll, upload, log]) await fs.writeFile(file, "");
	const env = {
		OMP_E2E_YELLOW_ROOT: root,
		HOME: home,
		USERPROFILE: home,
		APPDATA: app,
		LOCALAPPDATA: local,
		ProgramFiles: programs,
		"ProgramFiles(x86)": programs,
		PATH: [bin, path.dirname(process.execPath), path.join(t.env.SystemRoot ?? "C:\\Windows", "System32")].join(
			path.delimiter,
		),
		PATHEXT: ".EXE;.CMD;.BAT;.COM",
		OMP_CONFIG_ROOT: path.join(root, "config"),
		WELINK_DB_KEY: key,
		BUN_OPTIONS: `--preload=${path.join(import.meta.dir, "client-preload.ts").replaceAll("\\", "/")}`,
	};
	const db = new Database(path.join(account, "history.db"));
	db.exec(
		"CREATE TABLE RecordTab(RECORD_ID INTEGER PRIMARY KEY,GROUPID TEXT NOT NULL,GROUPNAME TEXT NOT NULL,UTCSTAMP INTEGER,SHOWTEXT TEXT,CONTENT TEXT,FILELIST TEXT)",
	);
	const insert = db.prepare("INSERT INTO RecordTab VALUES(?,?,?,?,?,'',?)");
	t.defer(() => {
		insert.finalize();
		db.close();
	});
	const writeRows = db.transaction((rows: HistoryRow[]) => {
		for (const row of rows) insert.run(row.id, row.group, row.name, stamp + row.id * 1000, row.text, row.files ?? "");
	});
	const control = (file: string, value: string) => fs.writeFile(path.join(root, file), value);
	const events = async (kind?: string): Promise<BoundaryEvent[]> => {
		const file = Bun.file(path.join(root, "boundary.jsonl"));
		if (!(await file.exists())) return [];
		// Only consume newline-terminated records while external processes are writing.
		return (await file.text())
			.split("\n")
			.slice(0, -1)
			.flatMap(line => {
				const event = JSON.parse(line) as BoundaryEvent;
				return !kind || event.kind === kind ? [event] : [];
			});
	};
	const confirm = (name: string) => fs.appendFile(log, `STOR ${name}\n226 Transfer complete.\n`);
	const probe = await t.run([process.execPath, path.join(import.meta.dir, "probe.ts")], { env });
	if (probe.code !== 0 || !probe.stdout.includes("mock process 4242 safe"))
		t.block("WeLink 外部进程/DLL 隔离预检失败，未启动产品：" + probe.stderr);
	const baselineEvents = (await events()).length;
	t.defer(async () => {
		t.capture(`WeLink:${instance}:边界`, JSON.stringify((await events()).slice(baselineEvents).slice(-35)));
		// Use only worker tokens observed from this test's own detached launches.
		const tokens = (await events("worker")).flatMap(e =>
			e.token && /^[a-f0-9-]{36}$/.test(e.token) ? [e.token] : [],
		);
		if (!tokens.length) return;
		const stops = tokens.map(token => path.join(state, token + ".stop"));
		for (const stop of stops) await fs.writeFile(stop, "");
		const limit = Date.now() + 10_000;
		while (stops.some(isFileLockHeld)) {
			await control("upload.release", "ok");
			for (const event of (await events("upload")).slice(-1)) if (event.name) await confirm(event.name);
			if (Date.now() >= limit) throw new Error("模拟 WeLink 后台实例没有释放本例租约");
			await Bun.sleep(100);
		}
	});
	return {
		root,
		env,
		account,
		reply,
		upload,
		events,
		baselineEvents,
		control,
		confirm,
		rows: (...rows: HistoryRow[]) => writeRows(rows),
		red: (id: number, text: string, files?: string) => ({ id, group: redGroup, name: "ReD_ - OmP", text, files }),
		yellow: (id: number, text: string, files?: string) => ({
			id,
			group: yellowGroup,
			name: "yellowomp",
			text,
			files,
		}),
		cli: (action?: string, overlay?: Record<string, string>) =>
			t.cli(["yellow-welink", ...(action ? [action] : [])], { env: { ...env, ...overlay } }),
	};
}
