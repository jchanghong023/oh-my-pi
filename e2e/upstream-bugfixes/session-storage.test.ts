import * as path from "node:path";
import { hashPath } from "@oh-my-pi/pi-utils/dirs";
import { git, initGitProject } from "../helpers/project";
import { test } from "../helpers/suite";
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
];
