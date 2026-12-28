import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("重复指定同名技能只补全最后一个，执行与重载一致", async (t: Context) => {
		const fixture = await localModel(t, () => modelReply("skill fixture received"));
		const name = "cli-explicit-duplicate";
		const command = `skill:${name}`;
		const first = path.join(t.dir, "first");
		const last = path.join(t.dir, "last");
		for (const [dir, description, content] of [
			[first, "First explicit description", "ONLY_FIRST_SKILL_BODY"],
			[last, "Last explicit description", "WINNING_SKILL_BODY"],
		]) {
			await Bun.write(
				path.join(dir, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${description}\n---\n\n${content}\n`,
			);
		}
		const client = await rpc(t, [...fixture.args, "--no-session", "--skill", first, "--skill", last]);
		for (const phase of ["初次加载", "重载之后"]) {
			t.step(`${phase}：查询公开命令列表，然后调用唯一的同名技能命令`);
			const response = await client.send({ type: "get_available_commands" });
			const commands = (response.data as { commands?: { name: string; description: string }[] } | undefined)
				?.commands;
			t.check(response.success === true && Array.isArray(commands), "RPC 返回实际可用的命令列表", response);
			t.equal(
				commands.filter(entry => entry.name === command).map(entry => entry.description),
				["Last explicit description"],
			);
			const count = fixture.requests.length;
			const turn = await client.send({ type: "prompt", message: `/${command} ${phase}` });
			t.check(turn.success === true, "技能命令成功提交", turn);
			await t.wait(() => fixture.requests.length > count, "模拟服务收到技能调用产生的真实模型请求");
			const payload = JSON.stringify(fixture.requests[count].messages);
			t.check(
				payload.includes("WINNING_SKILL_BODY") && !payload.includes("ONLY_FIRST_SKILL_BODY"),
				"发送最后一个技能的文件内容，不发送第一个同名技能",
				payload,
			);
			await t.wait(() => client.events.filter(event => event.type === "agent_end").length > count, "模型轮次结束");
			if (phase === "初次加载") {
				const reload = await client.send({ type: "prompt", message: "/reload" });
				t.check(reload.success === true, "运行公开的 /reload 命令成功", reload);
			}
		}
	}),
];
