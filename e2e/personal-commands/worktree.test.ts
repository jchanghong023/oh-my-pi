import * as fs from "node:fs/promises";
import * as path from "node:path";
import { git, initGitProject } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { openEditor, saveModels } from "../terminal-interaction/fixture";

export default [
	test("工作树只管理指定目录，默认清理空目录、未知内容和损坏的工作树", async (t: Context) => {
		await initGitProject(t, "main", { "tracked.txt": "source\n" });
		const base = path.join(t.dir, "managed");
		const options = { env: { OMP_WORKTREE_DIR: base } };
		const adjacent = path.join(t.dir, "adjacent");
		await git(t, t.cwd, "worktree", "add", "--detach", adjacent);
		const admin = await git(t, adjacent, "rev-parse", "--absolute-git-dir");
		await Bun.write(path.join(admin, "omp-session-worktree"), "owned");
		await fs.mkdir(path.join(base, "empty"), { recursive: true });
		await Bun.write(path.join(base, "notes", "draft"), "draft\n");
		await Bun.write(path.join(base, "broken", ".git"), "invalid\n");
		await Bun.write(path.join(base, "legacy", "stale", ".git"), "gitdir: ../missing/.git/worktrees/stale\n");
		await Bun.write(path.join(base, "sandbox", "m", "expired"), "task\n");
		const linked = path.join(base, "linked");
		await git(t, t.cwd, "worktree", "add", "--detach", linked);
		const shared = path.join(base, "shared");
		await git(t, t.cwd, "worktree", "add", "--detach", shared);
		const sharedAdmin = await git(t, shared, "rev-parse", "--absolute-git-dir");
		await Bun.write(path.join(sharedAdmin, "omp-session-worktree"), "shared");
		await fs.unlink(path.join(sharedAdmin, "HEAD"));
		const draft = path.join(shared, "tracked.txt");
		await Bun.write(draft, "local changes");

		const listing = await t.cli(["worktree", "list", "--json"], options);
		t.check(listing.code === 0, "列出工作树", listing);
		const entries: { path: string; kind: string }[] = JSON.parse(listing.stdout);
		t.equal(
			entries
				.map(entry => `${path.basename(entry.path)}:${entry.kind}`)
				.sort()
				.join(","),
			"broken:pr-checkout,empty:empty,linked:pr-checkout,notes:stray,sandbox:task-isolation,stale:pr-checkout",
		);
		const clear = await t.cli(["worktree", "clear", "--json"], options);
		t.check(clear.code === 0, "清理残留", clear);
		t.equal(await Bun.file(draft).text(), "local changes");
		for (const entry of entries) {
			if (entry.path === linked) t.equal((await fs.stat(linked)).isDirectory(), true);
			else t.equal(await fs.stat(entry.path).catch(error => error.code), "ENOENT");
		}
		const all = await t.cli(["worktree", "clear", "--all", "--json"], options);
		t.check(all.code === 0, "清理管理目录内的工作树", all);
		t.equal(await Bun.file(draft).text(), "local changes");
		t.equal(await fs.stat(linked).catch(error => error.code), "ENOENT");
		t.equal(await git(t, adjacent, "rev-parse", "HEAD"), await git(t, t.cwd, "rev-parse", "HEAD"));
	}),
	test("自动工作树遇到已占用的时间戳分支时仍从当前提交新建分支", async (t: Context) => {
		await saveModels(t);
		await initGitProject(t, "main", { "tracked.txt": "old\n" });
		const old = await git(t, t.cwd, "rev-parse", "HEAD");
		await git(t, t.cwd, "commit", "--allow-empty", "-m", "current");
		const head = await git(t, t.cwd, "rev-parse", "HEAD");
		const config = path.join(t.dir, "startup.yml");
		await Bun.write(config, "isolation:\n  backend: rcopy\nworktree:\n  onStart: create\n");
		// Reserve every candidate during startup without relying on two processes starting within one second.
		const start = Date.now();
		const refs = Array.from({ length: 120 }, (_, offset) => {
			const date = new Date(start + offset * 1000);
			const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString();
			const stamp = local.slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-");
			return `create refs/heads/wt/${stamp} ${old}\n`;
		});
		const reserved = await t.run(["git", "update-ref", "--stdin"], { stdin: refs.join("") });
		t.check(reserved.code === 0, "预留已有分支", reserved);
		const ui = await openEditor(t, ["--config", config]);
		await ui.wait(/Moved to worktree/);
		const listing = await git(t, t.cwd, "worktree", "list", "--porcelain");
		const linked = listing.split(/\r?\n\r?\n/).find(entry => entry.includes("branch refs/heads/wt/"));
		t.check(linked?.includes(`HEAD ${head}`), "新工作树使用当前提交，没有签出同名旧分支", listing);
	}),
];
