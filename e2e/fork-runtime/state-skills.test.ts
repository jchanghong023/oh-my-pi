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
