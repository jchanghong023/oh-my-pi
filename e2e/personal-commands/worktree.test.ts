import * as fs from "node:fs/promises";
import * as path from "node:path";
import { git, initGitProject } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { openEditor, saveModels, submit } from "../terminal-interaction/fixture";

export default [
	test("清理指定目录时保留启动时新建并由另一会话复用的工作树和本地改动", async (t: Context) => {
		await initGitProject(t, "main", { "tracked.txt": "source\n" });
		const base = path.join(t.dir, "managed");
		const options = { env: { OMP_WORKTREE_DIR: base } };
		const adjacent = path.join(t.dir, "adjacent");
		await git(t, t.cwd, "worktree", "add", "--detach", adjacent);
		const linked = path.join(base, "linked");
		await git(t, t.cwd, "worktree", "add", "--detach", linked);
		await saveModels(t);
		const head = await git(t, t.cwd, "rev-parse", "HEAD");
		const config = path.join(t.dir, "startup.yml");
		await Bun.write(config, "isolation:\n  backend: rcopy\nworktree:\n  onStart: create\n");
		const ui = await openEditor(t, ["--config", config], options.env);
		await ui.wait(/Moved to worktree/);
		const listing = await git(t, t.cwd, "worktree", "list", "--porcelain");
		const session = listing.split(/\r?\n\r?\n/).find(entry => entry.includes("branch refs/heads/wt/"));
		t.check(session?.includes(`HEAD ${head}`), "新工作树使用当前提交", listing);
		const shared = session?.match(/^worktree (.+)$/m)?.[1]?.trim();
		const relative = shared && path.relative(base, shared);
		t.check(
			shared && relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..",
			"会话工作树在管理目录内",
			listing,
		);
		const branch = await git(t, shared, "branch", "--show-current");
		const draft = path.join(shared, "tracked.txt");
		await Bun.write(draft, "local changes");

		t.step("另一会话复用启动时创建的工作树，退出后保留本地改动");
		const reuseConfig = path.join(t.dir, "reuse.yml");
		await Bun.write(reuseConfig, "isolation:\n  backend: rcopy\n");
		const other = await openEditor(t, ["--config", reuseConfig], options.env);
		await other.wait("Plain Fixture");
		await submit(other, `/wt ${branch}`);
		await other.wait(/Reused worktree/);
		await other.close();
		await ui.close();
		t.equal(await Bun.file(draft).text(), "local changes");

		t.step("列出并清理指定目录，保留共享工作树");

		const result = await t.cli(["worktree", "list", "--json"], options);
		t.check(result.code === 0, "列出工作树", result);
		const entries: { path: string; kind: string }[] = JSON.parse(result.stdout);
		t.equal(
			entries
				.map(entry => `${path.basename(entry.path)}:${entry.kind}`)
				.sort()
				.join(","),
			"linked:pr-checkout",
		);
		const clear = await t.cli(["worktree", "clear", "--json"], options);
		t.check(clear.code === 0, "默认清理保留有效工作树", clear);
		t.equal(await Bun.file(draft).text(), "local changes");
		t.equal((await fs.stat(linked)).isDirectory(), true);
		const all = await t.cli(["worktree", "clear", "--all", "--json"], options);
		t.check(all.code === 0, "清理管理目录内的工作树", all);
		t.equal(await Bun.file(draft).text(), "local changes");
		t.equal(await fs.stat(linked).catch(error => error.code), "ENOENT");
		t.equal(await git(t, adjacent, "rev-parse", "HEAD"), await git(t, t.cwd, "rev-parse", "HEAD"));
	}),
];
