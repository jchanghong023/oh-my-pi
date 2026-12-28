import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { localModel } from "./cli-model-fixture";

async function localGit(t: Context, cwd: string, args: string[], env: Record<string, string>): Promise<string> {
	const result = await t.run(["git", ...args], { cwd, env });
	t.check(result.code === 0, `本地 git ${args[0]} 成功`, result);
	return result.stdout.trim();
}

export default [
	test("工作树干净但分支领先时，两种提交预演均不推送", async (t: Context) => {
		if (!Bun.which("git", { PATH: t.env.PATH })) t.block("本地裸仓库夹具需要 git 可执行文件");
		const fixture = await localModel(t, () => new Response("clean tree must not invoke a model", { status: 400 }));
		const globalConfig = path.join(t.dir, "empty.gitconfig");
		const bare = path.join(t.dir, "remote.git");
		const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_TERMINAL_PROMPT: "0" };
		await Bun.write(globalConfig, "");
		const git = (...args: string[]) => localGit(t, t.cwd, args, env);
		const commit = (message: string) =>
			git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
		t.step("建立无网络的本地裸远端，准备一个尚未推送的提交");
		await git("init", "-q", "--bare", "--initial-branch=main", bare);
		await git("init", "-q", "--initial-branch=main");
		const file = path.join(t.cwd, "note.txt");
		await Bun.write(file, "remote baseline\n");
		await git("add", "note.txt");
		await commit("baseline");
		await git("remote", "add", "origin", bare.replaceAll("\\", "/"));
		await git("push", "-qu", "origin", "main");
		const remoteHead = () => localGit(t, bare, ["rev-parse", "refs/heads/main"], env);
		const before = await remoteHead();
		await Bun.write(file, "local change\n");
		await git("add", "note.txt");
		await commit("local-only");
		const ahead = await git("rev-parse", "HEAD");
		t.check(ahead !== before && (await git("status", "--porcelain")) === "", "本地分支领先且工作树没有未提交改动", {
			ahead,
			before,
		});
		for (const route of [[], ["--legacy"]]) {
			t.step(route.length ? "传统方式预演后检查远端引用" : "默认方式预演后检查远端引用");
			const result = await t.cli(
				["commit", "--dry-run", "--push", "--no-changelog", "--model", fixture.model, ...route],
				{ env },
			);
			t.check(result.code === 0 && result.stderr.includes("No changes to commit."), "预演成功报告没有改动", result);
			t.equal(await remoteHead(), before);
			t.equal(await git("rev-parse", "HEAD"), ahead);
		}
		t.step("仅去掉 --dry-run，用同一命令验证显式推送仍有效");
		const result = await t.cli(["commit", "--push", "--no-changelog", "--model", fixture.model], { env });
		t.check(result.code === 0, "显式推送成功", result);
		t.equal(await remoteHead(), ahead);
		t.equal(fixture.requests, []);
	}),
];
