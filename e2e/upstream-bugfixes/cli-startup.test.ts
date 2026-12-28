import * as path from "node:path";
import { test, type Context } from "../helpers/suite";

async function skillFlagExtension(t: Context): Promise<string> {
	const extension = path.join(t.dir, "skill-flag.ts");
	await Bun.write(
		extension,
		`export default function (pi) {
			pi.registerFlag("skill", { type: "boolean" });
			pi.on("session_start", (_, ctx) => {
				const loaded = ctx.skills.some(skill => skill.name === "cli-shadowed-skill");
				process.stderr.write("EXT_SKILL=" + pi.getFlag("skill") + "/" + loaded + "/" + process.env.OMP_PROFILE + "\\n");
			});
		}`,
	);
	return extension;
}

export default [
	...["--help", "-h"].map(flag =>
		test(`分隔符后的 ${flag} 不掩盖启动参数冲突`, async (t: Context) => {
			t.step("在 -- 后传入帮助字样，同时指定互斥的启动参数");
			const result = await t.cli(["--pi", "--no-tools", "--", flag]);
			t.check(
				result.code === 2 && /--pi fixes the tool surface/.test(result.stderr),
				"退出码 2 并报告工具参数冲突",
				result,
			);
			t.equal(result.stdout, "");
		}),
	),
	test("扩展的布尔 --skill 不吞掉配置档或提示词，也不装载同名路径", async (t: Context) => {
		const skill = path.join(t.dir, "cli-shadowed-skill");
		await Bun.write(
			path.join(skill, "SKILL.md"),
			"---\nname: cli-shadowed-skill\ndescription: Explicit skill fixture\n---\n\n# Skill fixture\n",
		);
		const extension = await skillFlagExtension(t);
		const args = [
			"--no-session",
			"--no-extensions",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
			"-e",
			extension,
			"--skill",
		];
		for (const [profileArgs, profile] of [
			[[], t.profile],
			[["-P", "work"], "work"],
		] as const) {
			t.step(
				profileArgs.length
					? "在扩展标志后指定 -P work，再传普通提示"
					: "将真实技能目录作为扩展布尔标志后的普通提示",
			);
			const result = await t.cli([...args, ...profileArgs, skill]);
			t.check(
				result.code === 1 && result.stderr.includes("No API key found for anthropic."),
				"提示进入无凭据的无终端运行路径，不实际发送模型请求",
				result,
			);
			t.equal(result.stderr.match(/^EXT_SKILL=.*$/gm), [`EXT_SKILL=true/false/${profile}`]);
		}
	}),
	test("项目和配置档存在 dotenv 时，禁用原生模块仍能显示静态帮助", async (t: Context) => {
		await Bun.write(path.join(t.cwd, ".env"), "OMP_E2E_HELP_PROBE=local\n");
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", "work", "agent", ".env"),
			"OMP_E2E_PROFILE_HELP_PROBE=work\n",
		);
		t.step("在独立 Bun 进程禁用 addons 后启动真实 --help");
		const result = await t.run([
			process.execPath,
			"--no-addons",
			path.join(t.root, "packages/coding-agent/src/cli.ts"),
			"-P",
			"work",
			"--help",
		]);
		t.check(
			result.code === 0 && result.stdout.includes("--max-context") && result.stdout.includes("--resume"),
			"退出码 0 且显示根命令帮助",
			result,
		);
	}),
];
