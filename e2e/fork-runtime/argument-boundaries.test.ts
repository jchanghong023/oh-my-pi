import { test, type Context } from "../helpers/suite";
import { privacyFixture, reply } from "./privacy-fixture";

export default [
	test("--tools 不吞掉 --pi 或分隔符，正文 update 不触发更新", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const env = { OMP_OFFLINE: "1" };
		const rejected = await fixture.run(["--tools", "--pi", "update"], env);
		t.equal(rejected.code, 1);
		t.check(
			rejected.stderr.includes("--pi is a session launch option and cannot be used with 'update'"),
			"拒绝将 PI 启动选项传给更新命令",
			rejected.stderr,
		);
		t.equal(fixture.chats, []);

		for (const args of [
			["--tools", "--"],
			["--tools", "read,bash", "--"],
		]) {
			t.step(`${args.join(" ")} update`);
			const result = await fixture.prompt("update", { args: ["--no-session", ...args], env });
			t.check(result.code === 0 && result.stdout.includes(reply), "正常返回模型回复", result);
			const chat = fixture.chats.at(-1)!;
			t.check(
				chat.messages.some(
					message => message.role === "user" && JSON.stringify(message.content).includes("update"),
				),
				"模型收到用户正文 update",
				chat.messages,
			);
			if (args.includes("read,bash")) t.equal(chat.tools?.map(tool => tool.function.name).sort(), ["bash", "read"]);
		}
	}),
];
