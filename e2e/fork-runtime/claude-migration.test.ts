import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { runtimeProvider } from "./state-provider";

export default [
	test("首次启动复制 Claude 命令时不迁移用户技能，同名项目技能仍优先", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Unexpected model invocation");
		const claude = path.join(t.dir, "claude-user");
		const env = { ...fixture.env, CLAUDE_CONFIG_DIR: claude };
		const name = "migration-review";
		for (const [root, marker] of [
			[claude, "USER"],
			[path.join(t.cwd, ".claude"), "PROJECT"],
		] as const) {
			await Bun.write(
				path.join(root, "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${marker} review\n---\n\n# ${marker} review\n`,
			);
		}
		await Bun.write(path.join(claude, "commands", "migration-command.md"), "Review this project");
		const ui = await terminal(t, [...fixture.args, "--no-session"], { env, cols: 160 });
		const offer = await ui.wait("migration-command");
		t.check(!offer.includes(name), "迁移清单不列出仍自动发现的 Claude 用户技能", offer);
		await ui.keys("down");
		await ui.keys("enter");
		await ui.wait("Kept 1 of 1 from Claude Code");
		await ui.close();
		const result = await t.cli(["read", `skill://${name}/SKILL.md`], { env });
		t.check(result.code === 0 && result.stdout.includes("# PROJECT review"), "迁移后读取项目版本", result);
	}),
];
