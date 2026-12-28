import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default ["goal", "goal-autopilot"].map(command =>
	test(`/${command} 流式轮中替换目标与补充输入仍按普通 steering 送达`, async (t: Context) => {
		const requests: Chat[] = [];
		const running = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.defer(() => release.resolve());
		const initial = "Investigate the original stream fixture";
		const replacement = "Investigate the revised stream fixture";
		const supplemental = "Additional stream constraint: do not alter the fixture";
		await Bun.write(nodePath.join(t.cwd, "stream.txt"), "stream fixture read evidence");
		const fixture = await provider(
			t,
			async chat => {
				const index = requests.push(chat);
				if (index === 1) {
					running.resolve();
					await release.promise;
					return reply("", [call("probe-read", "read", { path: "stream.txt" })]);
				}
				return reply("STREAM-REPLACEMENT-DELIVERED");
			},
			{ goal: { continuationModes: [] } },
		);
		const ui = await terminal(t, fixture.args, { env: fixture.env, cols: 135, rows: 52 });
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit(`/${command} ${initial}`);
		await running.promise;
		await submit(`/${command} set ${replacement}`);
		await ui.wait(replacement);
		await submit(supplemental);
		await ui.wait(supplemental);
		t.equal(requests.length, 1);
		release.resolve();
		await ui.wait("STREAM-REPLACEMENT-DELIVERED");
		const follow = requests
			.slice(1)
			.find(chat => chat.messages.some(message => message.role === "user" && text(message).endsWith(replacement)));
		t.check(
			follow,
			"流式轮放行后，替换正文以普通用户消息送达，不把斜杠命令投给模型",
			requests.map(chat => chat.messages.slice(-3)),
		);
		t.check(
			requests
				.slice(1)
				.some(chat =>
					chat.messages.some(message => message.role === "user" && text(message).endsWith(supplemental)),
				),
			"补充输入实际抵达模型，不因 autopilot 被丢弃",
			requests.map(chat => chat.messages.slice(-3)),
		);
		t.check(
			follow.messages.some(
				message => message.tool_call_id === "probe-read" && text(message).includes("stream fixture read evidence"),
			),
			"实际工具结果保留在同一会话",
			follow.messages.slice(-4),
		);
		t.equal(tools(follow).includes("ask"), command === "goal");
		await submit(`/${command} show`);
		await ui.wait(`Objective: ${replacement}`);
	}),
);
