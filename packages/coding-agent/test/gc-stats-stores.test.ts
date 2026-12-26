import { Database } from "bun:sqlite";
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { persistentStatsDbPath } from "@oh-my-pi/omp-stats/db-paths";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

function sessionRows(filename: string): string[] {
	using db = new Database(filename, { readonly: true });
	return db
		.query<{ session_file: string }, []>("SELECT session_file FROM messages")
		.all()
		.map(row => row.session_file);
}

test("archive removes the same session from intranet and ordinary reports, leaving paid verdicts", async () => {
	const sandbox = TempDir.createSync("omp-gc-stats-stores-");
	try {
		const agentDir = sandbox.join("agent");
		const preferred = sandbox.join("shared", "selected-stats.db");
		const config = sandbox.join("config");
		vi.spyOn(dirs, "getAgentDir").mockReturnValue(agentDir);
		vi.spyOn(dirs, "getConfigRootDir").mockReturnValue(config);
		vi.spyOn(dirs, "getAutoQaDbPath").mockReturnValue(path.join(config, "autoqa.db"));
		// Simulate an active intranet cache without touching the host's shared memory.
		vi.spyOn(dirs, "getStatsDbPath").mockReturnValue(preferred);
		const sessions = path.join(dirs.getSessionsDir(agentDir), "project");
		const archived = path.join(sessions, "older.jsonl");
		const retained = path.join(sessions, "recent.jsonl");
		const timestamp = new Date().toISOString();
		for (const file of [archived, retained]) {
			const header = {
				type: "session",
				version: 3,
				id: path.basename(file, ".jsonl"),
				timestamp,
				cwd: sandbox.path(),
			};
			const reply = { type: "message", message: { role: "assistant", content: [] } };
			await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(reply)}\n`);
		}
		const age = new Date(Date.now() - 90 * 86_400_000);
		await fs.utimes(archived, age, age);

		const persistent = persistentStatsDbPath();
		for (const filename of [persistent, preferred]) {
			await fs.mkdir(path.dirname(filename), { recursive: true });
			using db = new Database(filename);
			db.run(
				"CREATE TABLE messages (session_file TEXT NOT NULL, entry_id TEXT NOT NULL, timestamp INTEGER NOT NULL)",
			);
			db.run("INSERT INTO messages VALUES (?, 'archived', 1), (?, 'retained', 2)", [archived, retained]);
		}
		{
			using db = new Database(persistent);
			db.run("CREATE TABLE frustration_verdicts (prose_hash TEXT PRIMARY KEY)");
			db.run("INSERT INTO frustration_verdicts VALUES ('already-paid')");
		}

		const result = await runGcCommand({
			flags: {
				agentDir,
				archive: true,
				apply: true,
				coldArchiveAfterDays: 30,
				retainNewestGlobal: 0,
				retainNewestPerCwd: 0,
				blobs: false,
				wal: false,
			},
		});
		expect(result.archive).toMatchObject({ archived: 1, statsRowsDeleted: 2, errors: [] });
		expect(sessionRows(preferred)).toEqual([retained]);
		expect(sessionRows(persistent)).toEqual([retained]);
		using db = new Database(persistent, { readonly: true });
		expect(db.query("SELECT prose_hash FROM frustration_verdicts").all()).toEqual([{ prose_hash: "already-paid" }]);
	} finally {
		vi.restoreAllMocks();
		await sandbox.remove();
	}
});
