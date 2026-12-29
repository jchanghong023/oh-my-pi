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
		const missingPath = await fixture.run(["--extension", "--pi", "models", "--help"], env);
		t.equal(missingPath.code, 1);
		t.check(
			missingPath.stderr.includes("--pi is a session launch option and cannot be used with 'models'"),
			"扩展缺少路径时仍拒绝将 PI 启动选项传给管理命令",
			missingPath.stderr,
		);
		const missing = await fixture.prompt("update", { args: ["--no-session", "--mode", "--"], env });
		t.equal(missing.code, 2);
		t.check(missing.stderr.includes("--mode requires a value."), "未注册扩展开关时拒绝缺值", missing.stderr);
		t.equal(fixture.chats, []);

		const extension = `${t.cwd}/mode.ts`;
		await Bun.write(extension, 'export default pi => { pi.registerFlag("mode", { type: "boolean" }); };');
		for (const args of [
			["--tools", "--"],
			["--tools", "read,bash", "--"],
			["-e", extension, "--mode", "--"],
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
