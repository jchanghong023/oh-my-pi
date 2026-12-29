import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";

const marker = (version: number, source: string) => `sync(upstream): merge v${version} (can1357/oh-my-pi@${source})`;
const silent = { code: 0, stdout: "", stderr: "" };

async function fixture(t: Context) {
	const cwd = t.cwd;
	const env = {
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: path.join(t.dir, "gitconfig"),
		GIT_MERGE_AUTOEDIT: "no",
		LC_ALL: "C",
	};
	const write = (file: string, text: string) => Bun.write(path.join(cwd, file), text);
	const { scripts } = (await Bun.file(path.join(t.root, "package.json")).json()) as {
		scripts: Record<string, string>;
	};
	await fs.mkdir(path.join(cwd, "scripts"));
	await fs.copyFile(path.join(t.root, "scripts/fork-delta.sh"), path.join(cwd, "scripts/fork-delta.sh"));
	await write("package.json", JSON.stringify({ scripts: { "fork:delta": scripts["fork:delta"] } }));

	const runGit = (...args: string[]) =>
		t.run(["git", "-c", "user.name=OMP Acceptance", "-c", "user.email=omp@example.invalid", ...args], { cwd, env });
	const git = async (...args: string[]) => {
		const result = await runGit(...args);
		t.check(result.code === 0, `git ${args.join(" ")} 成功`, result);
		return result.stdout.trim();
	};
	await git("init", "--template=", "-b", "fork");
	await git("config", "core.autocrlf", "false");
	const commit = async (message: string) => {
		await git("add", "--all");
		await git("commit", "-m", message);
	};
	const delta = (auto = false) =>
		t.run(
			auto
				? [process.execPath, "run", "--silent", "fork:delta", "--if-merge"]
				: [process.execPath, "run", "fork:delta"],
			{ cwd, env },
		);
	return { write, git, runGit, commit, delta };
}

export default [
	test("Fork delta 按真实同步基线报告已提交与暂存差异，并识别重复热点", async (t: Context) => {
		t.step("建立两个已同步版本，将本地 upstream 分支留在旧版本");
		const { write, git, commit, delta } = await fixture(t);
		const hot = "packages/demo/src/hot.ts";
		const single = "packages/demo/src/single.ts";
		const core = (version: number, tail = "") => `// v${version}\n// alpha\n// beta\n// gamma\n// delta\n${tail}`;
		await fs.mkdir(path.dirname(path.join(t.cwd, hot)), { recursive: true });
		await write(hot, core(0));
		await write(single, core(0));
		await commit("Base");
		await git("switch", "-c", "source");
		await write("release.txt", "1\n");
		await commit("Upstream v1");
		const v1 = await git("rev-parse", "HEAD");
		await git("branch", "upstream", v1);
		await git("switch", "fork");
		await git("merge", "--no-ff", "-m", marker(1, v1), v1);
		await git("switch", "source");
		await write(hot, core(2));
		await write(single, core(2));
		await write("release.txt", "2\n");
		await commit("Upstream v2");
		const v2 = await git("rev-parse", "HEAD");
		await git("switch", "fork");
		await git("merge", "--no-ff", "-m", marker(2, v2), v2);
		await write(hot, core(2, "// fork hot\n"));
		await write(single, core(2, "// fork single\n"));
		await write("local.txt", "fork\n");
		await commit("Fork patches");

		t.step("手动报告以最近同步版本为基线，自动模式无合并时静默退出");
		const committed = await delta();
		t.check(
			committed.code === 0 && committed.stdout.startsWith(`Fork delta: committed HEAD vs upstream ${v2}`),
			"使用最近已同步的实际提交，而不是旧的 upstream 引用",
			committed,
		);
		t.check(
			committed.stdout.includes("Non-vendor: 3 files, +3 -0 (net +3); 2 modified existing, 1 new, 0 deleted"),
			"只统计三个 fork 文件",
			committed.stdout,
		);
		t.equal(await delta(true), silent);

		t.step("按完整 SHA 暂存合并，保留默认合并主题，并混入未暂存编辑");
		await git("switch", "source");
		await write(hot, core(3));
		await write("release.txt", "3\n");
		await commit("Upstream v3");
		const v3 = await git("rev-parse", "HEAD");
		await git("switch", "fork");
		await git("merge", "--no-commit", v3);
		await write("local.txt", "fork\nstaged\n");
		await git("add", "local.txt");
		await write("local.txt", "fork\nstaged\nunstaged\n");
		const pending = await delta(true);
		t.check(
			pending.code === 0 && pending.stdout.startsWith(`Fork delta: staged merge result vs upstream ${v3}`),
			"自动模式识别默认主题的上游合并",
			pending,
		);
		t.check(
			pending.stdout.includes("Non-vendor: 3 files, +4 -0 (net +4); 2 modified existing, 1 new, 0 deleted"),
			"计入暂存编辑，不计未暂存编辑",
			pending.stdout,
		);
		const hotspots = pending.stdout.match(/^ +\d+\/\d+ +\S+$/gm) ?? [];
		t.equal(
			hotspots.map(row => row.trim().split(/ +/)),
			[["2/2", hot]],
		);
	}),
	test("Fork delta 跳过无关合并并拒绝错误来源及未解决的上游冲突", async (t: Context) => {
		const { write, git, runGit, commit, delta } = await fixture(t);
		await write("shared.txt", "base\n");
		await commit("Base");
		await git("switch", "-c", "source");
		await write("release.txt", "1\n");
		await commit("Upstream v1");
		const v1 = await git("rev-parse", "HEAD");
		await git("switch", "fork");
		await git("merge", "--no-ff", "-m", marker(1, v1), v1);
		await git("switch", "-c", "topic");
		await write("topic.txt", "topic\n");
		await commit("Fork topic");
		const topic = await git("rev-parse", "HEAD");
		await git("switch", "fork");
		await write("shared.txt", "fork\n");
		await commit("Fork edit");

		t.step("无关分支的默认主题合并只在自动模式下静默跳过");
		await git("merge", "--no-commit", topic);
		t.equal(await delta(true), silent);
		const unrelated = await delta();
		t.check(
			unrelated.code !== 0 && !unrelated.stdout.includes("Fork delta:") && /upstream/i.test(unrelated.stderr),
			"手动模式拒绝无法识别来源的合并",
			unrelated,
		);
		await git("merge", "--abort");

		t.step("同步标记中的来源与真实合并父提交不符时拒绝报告");
		await git("merge", "--no-commit", "-m", marker(2, v1), topic);
		const mismatch = await delta();
		t.check(
			mismatch.code !== 0 &&
				!mismatch.stdout.includes("Fork delta:") &&
				/MERGE_HEAD|does not match/i.test(mismatch.stderr),
			"错误指出标记来源不匹配",
			mismatch,
		);
		await git("merge", "--abort");

		t.step("真实上游合并有未解决冲突时，自动模式也不能静默成功");
		await git("switch", "source");
		await write("shared.txt", "upstream\n");
		await commit("Upstream v2");
		const v2 = await git("rev-parse", "HEAD");
		await git("switch", "fork");
		const merge = await runGit("merge", "--no-commit", v2);
		t.check(merge.code !== 0 && merge.stdout.includes("CONFLICT"), "测试合并确实产生冲突", merge);
		const unresolved = await delta(true);
		t.check(
			unresolved.code !== 0 &&
				!unresolved.stdout.includes("Fork delta:") &&
				/conflict|unmerged/i.test(unresolved.stderr),
			"报告应提示先解决并暂存冲突",
			unresolved,
		);
	}),
];
