import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default ["goal", "goal-autopilot"].map(command =>
	test(`/${command} 预算触顶提醒与提高预算前后的工具规则`, async (t: Context) => {
		const requests: Chat[] = [];
		const objective = "Complete the budget fixture";
		const block = (
			await Bun.file(
				nodePath.join(t.root, "packages/coding-agent/src/prompts/goals/goal-autopilot-unattended.md"),
			).text()
		).trim();
		const fixture = await provider(
			t,
			chat => {
				requests.push(chat);
				return reply(`BUDGET-REPLY-${requests.length}`);
			},
			{ goal: { continuationModes: [] } },
		);
		const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 55 });
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit(`/${command} ${objective}`);
		await ui.wait("BUDGET-REPLY-1");
		await submit(`/${command} budget 1`);
		await ui.wait("Goal budget set to 1.");
		await submit(`/${command} show`);
		const limited = await ui.wait("Status: budget-limited");
		t.check(limited.includes(`Objective: ${objective}`), "预算限制保留原目标", limited);
		await submit(`/${command} Bare replacement must not start`);
		await ui.wait("Goal mode is already active.");
		await submit("Probe while limited");
		await t.wait(
			() =>
				requests.some(chat =>
					chat.messages.some(message => message.role === "user" && text(message).endsWith("Probe while limited")),
				),
			"预算耗尽仍可手工发起模型探针",
		);
		const limitedInput = requests.find(chat =>
			chat.messages.some(message => message.role === "user" && text(message).endsWith("Probe while limited")),
		)!;
		t.check(tools(limitedInput).includes("ask"), "预算耗尽后恢复 ask", tools(limitedInput));
		const reminder = limitedInput.messages.findLast(
			message => text(message).includes("Active goal token budget reached.") && text(message).includes(objective),
		);
		t.check(reminder, "预算触顶提醒保留目标原文并进入真实请求", limitedInput.messages.slice(-5));
		t.equal(text(reminder).includes(block), command === "goal-autopilot");
		await submit(`/${command} budget 10000`);
		await ui.wait("Goal budget set to 10000.");
		await submit("Probe after budget increase");
		await t.wait(
			() =>
				requests.some(chat =>
					chat.messages.some(
						message => message.role === "user" && text(message).endsWith("Probe after budget increase"),
					),
				),
			"提高预算后原目标继续约束下一轮工具",
		);
		const activeInput = requests.find(chat =>
			chat.messages.some(
				message => message.role === "user" && text(message).endsWith("Probe after budget increase"),
			),
		)!;
		t.equal(tools(activeInput).includes("ask"), command === "goal");
		t.check(
			requests.every(chat =>
				chat.messages.every(message => !text(message).includes("Bare replacement must not start")),
			),
			"预算限制时遭拒的裸目标没有发送",
			requests.length,
		);
	}),
);
