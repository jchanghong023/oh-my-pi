import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { localModel, modelReply } from "./cli-model-fixture";
import { windowsExecutableFixture } from "./cli-windows-exe";

export default [
	test("在 Git 子目录查找提及，后台 gh 从仓库根执行并显示仓库限定的结果", async (t: Context) => {
		if (!Bun.which("git", { PATH: t.env.PATH })) t.block("GitHub 提及夹具需要本地 git 可执行文件");
		const git = await t.run(["git", "init", "-q", "--initial-branch=main"], {
			env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(t.dir, "unused.gitconfig") },
		});
		t.check(git.code === 0, "隔离项目成功初始化 Git", git);
		const cwd = path.join(t.cwd, "nested");
		await fs.mkdir(cwd);
		const trace = path.join(t.dir, "gh-requests.txt");
		const bin = await windowsExecutableFixture(
			t,
			"gh",
			String.raw`using System;
using System.IO;
class Github {
	static int Main(string[] args) {
		if (args.Length < 2) return 1;
		if (args[0] == "repo" && args[1] == "view") {
			File.AppendAllText(Environment.GetEnvironmentVariable("OMP_GH_TRACE"), Environment.CurrentDirectory + "\n");
			Console.WriteLine("https://github.com/e2e-fixture/repo");
			return 0;
		}
		if (args[0] == "pr" && args[1] == "list") {
			Console.WriteLine("[{\"number\":12,\"title\":\"Fixture PR from repository root\",\"state\":\"OPEN\",\"isDraft\":false,\"author\":{\"login\":\"fixture\"},\"updatedAt\":\"2026-01-01T00:00:00Z\"}]");
			return 0;
		}
		if (args[0] == "issue" && args[1] == "list") {
			Console.WriteLine("[]");
			return 0;
		}
		return 1;
	}
}
`,
		);
		const fixture = await localModel(t, () => modelReply("unexpected GitHub model request"));
		const marker = "test-local-gh-token";
		t.secret(marker);
		const ui = await terminal(t, [...fixture.args, "--no-session"], {
			cwd,
			cols: 120,
			rows: 38,
			env: { PATH: bin, OMP_GH_TRACE: trace, GH_TOKEN: marker },
		});
		await ui.wait(/fixture/i);
		t.step("从子目录打开 GitHub PR 提及菜单，等待外部 gh 响应和用户可见补全项");
		await ui.type("@git:pr:");
		const menu = await ui.wait("Fixture PR from repository root");
		t.check(menu.includes("Fixture PR from repository root"), "使用受控 gh 返回的真实 PR 列表补全", menu);
		const lookups = (await Bun.file(trace).text()).trim().split(/\r?\n/);
		t.check(
			lookups.length > 0 && lookups.every(dir => path.resolve(dir) === path.resolve(t.cwd)),
			"后台 gh 进程的 cwd 是 Git 根目录而不是 nested",
			lookups,
		);
		await ui.keys("enter");
		const selected = await ui.wait("pr://e2e-fixture/repo/12");
		t.check(selected.includes("pr://e2e-fixture/repo/12"), "插入的 PR 链接保留仓库限定且没有提交消息", selected);
		t.equal(fixture.requests, []);
	}),
];
