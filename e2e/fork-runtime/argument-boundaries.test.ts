import { test, type Context } from "../helpers/suite";
import { privacyFixture, reply } from "./privacy-fixture";

export default [
	test("启用扩展的布尔开关后正常发送只读审查请求", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const env = { OMP_OFFLINE: "1" };
		const extension = `${t.cwd}/mode.ts`;
		await Bun.write(extension, 'export default pi => { pi.registerFlag("review-only", { type: "boolean" }); };');
		const request = "Summarize the latest project changes.";
		const result = await fixture.prompt(request, {
			args: ["--no-session", "--tools", "read,bash", "-e", extension, "--review-only"],
			env,
		});
		t.check(result.code === 0 && result.stdout.includes(reply), "正常返回模型回复", result);
		const chat = fixture.chats.at(-1)!;
		t.check(
			chat.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(request)),
			"模型收到完整用户请求",
			chat.messages,
		);
		t.equal(chat.tools?.map(tool => tool.function.name).sort(), ["bash", "read"]);
	}),
];
