import * as path from "node:path";
import { hashPath } from "@oh-my-pi/pi-utils/dirs";
import { git, initGitProject } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { runSessionSdk } from "./session-sdk";

export default [
	test("清理工作树后，原项目仍能找到并迁回在工作树内新建的会话", async t => {
		await initGitProject(t, "main", { "tracked.txt": "initial\n" });
		const tree = path.join(t.dir, `feature-${hashPath(t.cwd)}`);
		await git(t, t.cwd, "worktree", "add", "-b", "feature", tree);
		const id = await runSessionSdk(
			t,
			`const manager = SessionManager.create(process.argv.at(-1));
			try {
				manager.appendMessage({ role: "user", content: "new worktree session", timestamp: Date.now() });
				await manager.ensureOnDisk();
				await manager.flush();
				console.log(manager.getSessionId());
			} finally { await manager.close(); }`,
			[tree],
		);
		await git(t, t.cwd, "worktree", "remove", tree);
		await git(t, t.cwd, "worktree", "prune");
		const stdout = await runSessionSdk(
			t,
			`const cwd = process.cwd();
			const rows = await (await SessionManager.listForPicker(cwd)).complete;
			const row = rows.find(item => item.id === process.argv.at(-1));
			if (!row || !(await SessionManager.isStrandedIn(row, cwd))) throw new Error("Missing worktree session");
			const manager = await SessionManager.openRelocated(row.path, row.cwd, cwd);
			try { console.log(JSON.stringify([manager.getSessionId(), manager.getCwd()])); }
			finally { await manager.close(); }`,
			[id.trim()],
		);
		t.equal(JSON.parse(stdout), [id.trim(), t.cwd]);
	}),
	test("跨项目历史同时列出 259 和 260 字符会话目录且返回普通绝对路径", async t => {
		const stdout = await runSessionSdk(
			t,
			`const sessionsRoot = getSessionsDir();
			const expected = [];
			for (const [project, length] of [["Alpha", 259], ["Beta", 260]]) {
				const cwd = path.join(process.cwd(), project);
				await mkdir(cwd);
				const prefix = project.padEnd(length - sessionsRoot.length - 1, "a");
				const bucket = path.join(sessionsRoot, prefix);
				if (bucket.length !== length) throw new Error("Invalid session bucket boundary fixture: " + bucket.length);
				for (const turn of [1, 2]) {
					const manager = SessionManager.create(cwd, bucket);
					const firstMessage = project + " session " + turn;
					try {
						manager.appendMessage({ role: "user", content: firstMessage, timestamp: Date.now() });
						await manager.ensureOnDisk();
						await manager.flush();
						expected.push({ cwd, firstMessage, id: manager.getSessionId(), path: path.join(bucket, path.basename(manager.getSessionFile())) });
					} finally { await manager.close(); }
				}
			}
			const actual = (await SessionManager.listAll()).map(({ cwd, firstMessage, id, path }) => ({ cwd, firstMessage, id, path }));
			console.log(JSON.stringify({ actual, expected }));`,
		);
		const { actual, expected } = JSON.parse(stdout) as {
			actual: { firstMessage: string }[];
			expected: { firstMessage: string }[];
		};
		const byPrompt = (a: { firstMessage: string }, b: { firstMessage: string }) =>
			a.firstMessage.localeCompare(b.firstMessage);
		t.equal(actual.sort(byPrompt), expected.sort(byPrompt));
	}),
	test("删除 SQL 会话清除 Windows 路径下的附件，缺失日志可补清且相邻会话不变", async (t: Context) => {
		const stdout = await runSessionSdk(
			t,
			`const db = new SQL("sqlite::memory:");
			const store = await SqlSessionStorage.create({ client: db });
			const manager = SessionManager.create(process.cwd(), path.join(process.cwd(), "sessions"), store);
			try {
				const dir = path.join(process.cwd(), "sessions");
				const transcript = path.join(dir, "drop.jsonl");
				const interrupted = path.join(dir, "interrupted.jsonl");
				const keep = path.join(dir, "drop-next.jsonl");
				const artifact = path.join(dir, "drop", "nested", "result.txt");
				const orphan = path.join(dir, "interrupted", "other.txt");
				const retained = path.join(dir, "drop-next", "result.txt");
				for (const [file, content] of [[transcript, "drop transcript"], [artifact, "drop nested output"], [interrupted, "interrupted transcript"], [orphan, "prior orphan"], [keep, "neighbor transcript"], [retained, "neighbor output"]]) {
					await store.writeText(file, content);
				}
				await store.drain();
				const unnamed = path.join(dir, ".jsonl");
				const explicit = await SessionManager.open(unnamed, dir, store);
				await explicit.close();
				await manager.dropSession(unnamed);
				const before = (await db.unsafe("SELECT path FROM omp_session_files")).length;
				await manager.dropSession(transcript);
				const normal = [transcript, artifact, keep, retained].map(file => store.existsSync(file));
				await db.unsafe("CREATE TRIGGER interrupt_artifact BEFORE DELETE ON omp_session_files WHEN OLD.content = 'prior orphan' BEGIN SELECT RAISE(ABORT, 'fixture interrupt after transcript deletion'); END");
				let interruptedError;
				try {
					await manager.dropSession(interrupted);
				} catch (error) {
					interruptedError = String(error);
				}
				const interruptedRows = await db.unsafe("SELECT content FROM omp_session_files ORDER BY content");
				await db.unsafe("DROP TRIGGER interrupt_artifact");
				const reopened = await SqlSessionStorage.create({ client: db });
				const retry = SessionManager.create(process.cwd(), dir, reopened);
				try {
					await retry.dropSession(interrupted);
					const rows = await db.unsafe("SELECT content FROM omp_session_files ORDER BY content");
					const indexed = [interrupted, orphan, keep, retained].map(file => reopened.existsSync(file));
					console.log(JSON.stringify({ before, normal, interruptedError, interruptedRows, rows, indexed }));
				} finally {
					await retry.close();
				}
			} finally {
				await manager.close();
				await db.end();
			}`,
		);
		const result = JSON.parse(stdout) as {
			before: number;
			normal: boolean[];
			interruptedError?: string;
			interruptedRows: { content: string }[];
			rows: { content: string }[];
			indexed: boolean[];
		};
		const neighbor = [{ content: "neighbor output" }, { content: "neighbor transcript" }];
		t.equal(result.before, 6);
		t.equal(result.normal, [false, false, true, true]);
		t.check(
			result.interruptedError?.includes("fixture interrupt after transcript deletion"),
			"数据库在清理附件时返回预定错误",
			result,
		);
		t.equal(result.interruptedRows, [...neighbor, { content: "prior orphan" }]);
		t.step("重新打开 SQL 存储后重试，应清除孤儿且保留邻居的日志和附件");
		t.equal({ rows: result.rows, indexed: result.indexed }, { rows: neighbor, indexed: [false, false, true, true] });
	}),
];
