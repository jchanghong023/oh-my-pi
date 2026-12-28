import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { runtimeProvider, sendPrompt } from "./state-provider";

async function writeSkill(dir: string, name: string, marker: string) {
	await Bun.write(
		path.join(dir, name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${marker}\n---\n\n# ${marker}\n`,
	);
}

async function skillCommands(t: Context, profile: string) {
	const fixture = await runtimeProvider(t, () => "Unexpected model invocation");
	await fixture.configure(profile);
	const client = await rpc(t, ["--profile", profile, "--no-session", ...fixture.args], { env: fixture.env });
	const response = await client.send({ type: "get_available_commands" });
	t.check(response.success === true, "CLI 的 RPC 返回可用命令", response);
	await client.close();
	t.equal(fixture.chats.length, 0);
	const { commands } = response.data as { commands: { name: string; source: string; description?: string }[] };
	return commands.filter(command => command.source === "skill");
}

async function readSkill(t: Context, profile: string, name: string) {
	const result = await t.cli(["--profile", profile, "read", `skill://${name}/SKILL.md`]);
	t.check(result.code === 0, `成功读取 skill://${name}/SKILL.md`, result);
	return result.stdout;
}

export default [
	test("内置技能覆盖项目和 Codex 同名技能，命令列表没有来源别名", async (t: Context) => {
		const name = "jch-grill-me";
		await Promise.all([
			writeSkill(path.join(t.cwd, ".omp", "skills"), name, "PROJECT-COLLISION"),
			writeSkill(path.join(t.cwd, ".codex", "skills"), name, "CODEX-COLLISION"),
		]);
		const commands = await skillCommands(t, "work");
		const matches = commands.filter(command => command.name.includes(name));
		t.equal(
			matches.map(command => command.name),
			[`skill:${name}`],
		);
		t.check(
			!/PROJECT-COLLISION|CODEX-COLLISION/.test(matches[0]?.description ?? ""),
			"唯一命令描述来自内置技能",
			matches,
		);
		const selected = await readSkill(t, "work", name);
		t.check(
			selected.includes("设计树") && !/PROJECT-COLLISION|CODEX-COLLISION/.test(selected),
			"读取内置技能正文而非两个冲突文件",
			selected,
		);
		t.step("用户提交唯一的 /skill 命令，检查隔离模型实际收到的技能内容");
		const fixture = await runtimeProvider(t, () => "Bundled skill invocation fixture");
		await fixture.configure("work");
		const client = await rpc(t, ["--profile", "work", "--no-session", ...fixture.args], { env: fixture.env });
		await sendPrompt(t, client, "call-skill", `/skill:${name} E2E-SKILL-ARGS`);
		const prompt = JSON.stringify(fixture.chats[0]?.messages) ?? "";
		t.check(
			prompt.includes("设计树") &&
				prompt.includes("E2E-SKILL-ARGS") &&
				!/PROJECT-COLLISION|CODEX-COLLISION/.test(prompt),
			"调用实际传递内置正文和用户参数",
			prompt.slice(-2000),
		);
		await client.close();
	}),
	test("命名配置档共享默认用户技能，版本优先级为项目、当前配置档、默认用户和 Codex", async (t: Context) => {
		const name = "e2e-shared-skill";
		const root = t.env.OMP_CONFIG_ROOT;
		const global = path.join(root, "agent", "skills");
		const work = path.join(root, "profiles", "work", "agent", "skills");
		await Promise.all([
			writeSkill(work, name, "WORK-VERSION"),
			writeSkill(work, "e2e-work-only", "WORK-ONLY"),
			writeSkill(global, name, "USER-VERSION"),
			writeSkill(global, "e2e-user-only", "USER-ONLY"),
			writeSkill(path.join(t.cwd, ".codex", "skills"), name, "CODEX-VERSION"),
			writeSkill(path.join(t.cwd, ".codex", "skills"), "e2e-codex-only", "CODEX-ONLY"),
		]);
		for (const [profile, marker, workOnly] of [
			["work", "WORK-VERSION", true],
			["personal", "USER-VERSION", false],
		] as const) {
			t.step(`检查 ${profile} 的技能命令与实际正文`);
			const commands = await skillCommands(t, profile);
			t.equal(
				commands.filter(command => command.name.includes(name)).map(command => [command.name, command.description]),
				[[`skill:${name}`, marker]],
			);
			t.equal(
				commands.some(command => command.name === "skill:e2e-work-only"),
				workOnly,
			);
			for (const unique of ["e2e-user-only", "e2e-codex-only"]) {
				t.check(
					commands.some(command => command.name === `skill:${unique}`),
					`${profile} 仍发现 ${unique}`,
					commands,
				);
			}
			const selected = await readSkill(t, profile, name);
			t.check(selected.includes(`# ${marker}`), `${profile} 读取 ${marker} 正文`, selected);
		}
		await writeSkill(path.join(t.cwd, ".omp", "skills"), name, "PROJECT-VERSION");
		const selected = await readSkill(t, "work", name);
		t.check(selected.includes("# PROJECT-VERSION"), "同名项目技能覆盖 work 文件", selected);
	}),
	test("默认发现 Claude 用户技能，同时优先采用同名 Claude 项目技能", async (t: Context) => {
		const home = path.join(t.env.HOME, ".claude", "skills");
		const project = path.join(t.cwd, ".claude", "skills");
		await Promise.all([
			writeSkill(home, "e2e-claude-shared", "CLAUDE-USER-LOSER"),
			writeSkill(home, "e2e-claude-user-only", "CLAUDE-USER-ONLY"),
			writeSkill(project, "e2e-claude-shared", "CLAUDE-PROJECT-WINNER"),
		]);
		const commands = await skillCommands(t, "work");
		t.equal(
			commands
				.filter(command => command.name.includes("e2e-claude-shared"))
				.map(command => [command.name, command.description]),
			[["skill:e2e-claude-shared", "CLAUDE-PROJECT-WINNER"]],
		);
		t.check(
			commands.some(command => command.name === "skill:e2e-claude-user-only"),
			"用户独有技能没有因项目技能而丢失",
			commands,
		);
		for (const [name, marker] of [
			["e2e-claude-shared", "CLAUDE-PROJECT-WINNER"],
			["e2e-claude-user-only", "CLAUDE-USER-ONLY"],
		]) {
			const selected = await readSkill(t, "work", name);
			t.check(selected.includes(`# ${marker}`), `读取 ${marker} 正文`, selected);
		}
	}),
];
