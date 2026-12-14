import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $env } from "@oh-my-pi/pi-utils/env";
import { CString, dlopen, JSCallback, type Pointer, ptr, read } from "bun:ffi";

export class TransferError extends Error {}

async function newest(files: string[]) {
	const existing = await Promise.all(
		files.map(async file => ({
			file,
			time: await fs.stat(file).then(
				s => (s.isFile() ? s.mtimeMs : 0),
				() => 0,
			),
		})),
	);
	return existing.filter(f => f.time).sort((a, b) => b.time - a.time)[0]?.file;
}

async function children(root: string, name: string) {
	return (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
		.filter(e => e.isDirectory())
		.map(e => path.join(root, e.name, name));
}

async function driverPath() {
	for (const base of [
		$env["ProgramFiles(x86)"],
		$env.ProgramFiles,
		$env.LOCALAPPDATA && path.join($env.LOCALAPPDATA, "Programs"),
	]) {
		if (!base || !path.isAbsolute(base)) continue;
		const root = path.join(base, "WeLink_Desktop");
		const dll = await newest([path.join(root, "wxsqlite.dll"), ...(await children(root, "wxsqlite.dll"))]);
		if (dll) return dll;
	}
	throw new TransferError("未找到 WeLink 的 wxsqlite.dll");
}

// WeLink ships its own encrypted SQLite build. Never open history.db with bun:sqlite.
export async function openHistory(key: string) {
	const root = path.join($env.APPDATA, "WeLink_Desktop", "appdata", "IM");
	const files = await children(root, "history.db");
	const file =
		(await newest(
			files.filter(f => path.basename(path.dirname(f)).toLowerCase() === $env.USERNAME?.toLowerCase()),
		)) ?? (await newest(files));
	if (!file) throw new TransferError("找不到 WeLink 历史库，请先登录");
	const dll = await driverPath();
	const lib = dlopen(dll, {
		sqlite3_open_v2: { args: ["ptr", "ptr", "int", "ptr"], returns: "int" },
		sqlite3_key: { args: ["ptr", "ptr", "int"], returns: "int" },
		sqlite3_exec: { args: ["ptr", "ptr", "callback", "ptr", "ptr"], returns: "int" },
		sqlite3_busy_timeout: { args: ["ptr", "int"], returns: "int" },
		sqlite3_close: { args: ["ptr"], returns: "int" },
	});
	const api = lib.symbols;
	const slot = new BigUint64Array(1);
	const rc = api.sqlite3_open_v2(Buffer.from(file + "\0"), slot, 1, null);
	const db = read.ptr(ptr(slot)) as Pointer;
	function close() {
		if (db) api.sqlite3_close(db);
		lib.close();
	}
	function query(sql: string) {
		const rows: string[][] = [];
		// sqlite3_exec invokes this synchronously. Copy each column before the callback returns.
		const collect = new JSCallback(
			(_ctx: number, count: number, values: number) => {
				const row: string[] = [];
				for (let i = 0; i < count; i++) {
					const value = read.ptr(values, i * 8) as Pointer;
					row.push(value ? new CString(value).toString() : "");
				}
				rows.push(row);
				return 0;
			},
			{ args: ["ptr", "int", "ptr", "ptr"], returns: "int" },
		);
		try {
			if (api.sqlite3_exec(db, Buffer.from(sql + "\0"), collect.ptr, null, null) !== 0)
				throw new TransferError("读取 WeLink 历史库失败，请检查 WELINK_DB_KEY 和客户端版本");
			return rows;
		} finally {
			collect.close();
		}
	}
	try {
		if (rc || !db) throw new TransferError("无法只读打开 WeLink 历史库");
		const bytes = Buffer.from(key);
		const result = api.sqlite3_key(db, bytes, bytes.length);
		bytes.fill(0);
		if (result) throw new TransferError("WELINK_DB_KEY 验证失败");
		api.sqlite3_busy_timeout(db, 1000);
		const group = query(
			"SELECT GROUPID,GROUPNAME FROM RecordTab GROUP BY GROUPID,GROUPNAME ORDER BY max(RECORD_ID) DESC",
		).find(([id, name]) => /^\d+$/.test(id) && name.replace(/[\s_-]/g, "").toLowerCase() === "redomp")?.[0];
		if (!group) throw new TransferError("当前账号找不到 redomp 群聊记录");
		const from = " FROM RecordTab WHERE GROUPID='" + group + "'";
		return {
			close,
			account: path.dirname(file),
			group,
			tail: Number(query("SELECT max(RECORD_ID)" + from)[0][0]),
			after(cursor: number) {
				return query("SELECT RECORD_ID" + from + " AND RECORD_ID > " + cursor + " ORDER BY RECORD_ID").map(([id]) =>
					Number(id),
				);
			},
			messages(ids: number[]) {
				if (!ids.length || !ids.every(Number.isSafeInteger)) throw new TransferError("待发记录号无效");
				const rows = query(
					"SELECT RECORD_ID,UTCSTAMP,SHOWTEXT,CONTENT,FILELIST" +
						from +
						" AND RECORD_ID IN (" +
						ids.join(",") +
						") ORDER BY RECORD_ID",
				);
				if (rows.length !== ids.length) throw new TransferError("待发记录缺失，已保留待发编号");
				return rows.map(([id, time, text, content, files]) => ({
					id: Number(id),
					time: Number(time),
					text: text || content.match(/<!\[CDATA\[([\s\S]*?)\]\]>/)?.[1] || "",
					files,
				}));
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
