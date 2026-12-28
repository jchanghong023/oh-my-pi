import * as path from "node:path";
import { windowsExecutableFixture } from "../upstream-bugfixes/cli-windows-exe";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "../terminal-interaction/fixture";

export default [
	test("远程 PR 审查通过隔离 gh 获取差异，审查员读取远程文件而不是本地同名文件", async (t: Context) => {
		const initialized = await t.run(["git", "init", "-b", "acceptance-local"]);
		t.check(initialized.code === 0, "创建隔离 Git 仓库", initialized);
		await Bun.write(path.join(t.cwd, "remote-only.txt"), "not-the-remote-file\n");
		const log = path.join(t.dir, "gh-argv.txt");
		const patch = [
			"diff --git a/remote-only.txt b/remote-only.txt",
			"index acc1234..acc5678 100644",
			"--- a/remote-only.txt",
			"+++ b/remote-only.txt",
			"@@ -1 +1,2 @@",
			"-original-remote-line",
			"+updated-remote-line",
			"+second-remote-line",
			"",
		].join("\n");
		const bin = await windowsExecutableFixture(
			t,
			"gh",
			`
using System;
using System.IO;
class FixtureGh {
  public static int Main(string[] args) {
    File.AppendAllText(Environment.GetEnvironmentVariable("OMP_E2E_GH_LOG"), string.Join(" ", args) + "\\n");
    if (args.Length >= 3 && args[0] == "pr" && args[1] == "diff" && args[2] == "42") {
      Console.Write(${JSON.stringify(patch)});
      return 0;
    }
    return 1;
  }
}`,
		);
		const env = {
			PATH: `${bin}${path.delimiter}${t.env.PATH ?? ""}`,
			OMP_E2E_GH_LOG: log,
			GH_CONFIG_DIR: path.join(t.dir, "gh-config"),
		};
		const gh = Bun.which("gh", { PATH: env.PATH });
		t.check(gh && path.relative(bin, gh).toLowerCase() === "gh.exe", "绝不回退到日常 GitHub CLI", gh);

		const delegated = "Read the assigned remote fixture patch.";
		const response = "Remote fixture review dispatched.";
		let mainPrompt = "";
		let reviewerDiff = "";
		let link = "";
		const agent = await localModel(t, ({ messages }) => {
			const users = messages.filter(message => message.role === "user").map(message => modelText(message.content));
			const results = messages.filter(message => message.role === "tool");
			if (users.some(text => text.includes(delegated))) {
				if (!results.length)
					return invokeTool("remote-read", "read", { intent: "Reading the assigned remote patch", path: link });
				const diff = results
					.map(message => modelText(message.content))
					.find(text => text.includes("updated-remote-line"));
				if (diff) reviewerDiff = diff;
				if (results.length === 1 && diff)
					return invokeTool("remote-finish", "yield", {
						data: {
							overall_correctness: "correct",
							explanation: "Checked the mocked remote diff.",
							confidence: 1,
						},
					});
				return { content: "Remote fixture child completed." };
			}
			const review = users.find(text => text.includes("Code Review Request"));
			if (!review || results.length) return { content: response };
			mainPrompt = review;
			link = review.match(/`(pr:\/\/[^`]*\/diff\/[^`]+)`/)?.[1] ?? "";
			if (!link) return { content: response };
			return invokeTool("remote-review", "task", {
				intent: "Assigning the remote diff URL to one reviewer",
				context: `Use only ${link}`,
				tasks: [
					{
						agent: "reviewer",
						name: "remote-reviewer",
						task: delegated,
						solutionSpace: "Read the remote diff without changing files.",
					},
				],
			});
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, plan: model },
				task: { structured: true, prewalk: false },
			}),
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")], env);
		await ui.wait("Plain Fixture");
		await submit(ui, "/review fixture-owner/isolated-repo#42");
		await ui.wait(response);
		t.check(
			/pr diff 42.*--repo fixture-owner\/isolated-repo/.test(await Bun.file(log).text()),
			"真实命令调用隔离替身读取指定 PR",
			await Bun.file(log).text(),
		);
		t.check(
			/remote-only\.txt\|\+2\/-1/.test(mainPrompt) && link.startsWith("pr://fixture-owner/isolated-repo/42/diff/"),
			"主模型收到远程文件统计和可派发的文件链接",
			mainPrompt,
		);
		t.check(!mainPrompt.includes("updated-remote-line"), "主模型未收到远程差异正文", mainPrompt);
		await t.wait(() => reviewerDiff.length > 0, "审查员从链接读到远程差异", 5_000);
		t.check(
			reviewerDiff.includes("+second-remote-line") && !reviewerDiff.includes("not-the-remote-file"),
			"审查员读取的是替身返回的 PR diff，不是本地同名文件",
			reviewerDiff,
		);
	}),
];
