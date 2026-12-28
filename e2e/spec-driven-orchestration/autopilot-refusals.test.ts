import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { type Chat, provider, reply, text } from "../fast-exploration/provider";

export default [false, true].map(plan =>
	test(
		plan ? "计划模式拒绝普通和无人值守目标，不误发任务正文" : "设置禁用 goal 时普通和无人值守命令均拒绝，不误发正文",
		async (t: Context) => {
			const input: Chat[] = [];
			const fixture = await provider(
				t,
				chat => {
					input.push(chat);
					return reply("REFUSAL-FIXTURE-READY");
				},
				plan ? {} : { goal: { enabled: false } },
			);
			const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 48 });
			await ui.wait(/⬢ fixture/);
			async function submit(command: string) {
				await ui.type(command);
				await ui.keys("enter");
			}
			if (plan) {
				await submit("/plan");
				await ui.wait("Plan mode enabled.");
			}
			const refusal = plan ? "Exit plan mode first." : "Goal mode is disabled.";
			for (const command of ["/goal", "/goal-autopilot"]) {
				await submit(`${command} Reject this isolated objective`);
				await ui.wait(refusal);
			}
			if (plan) {
				await submit("/plan");
				await ui.wait("Plan mode disabled.");
			}
			await submit("Probe after both refusals");
			await ui.wait("REFUSAL-FIXTURE-READY");
			const users = input.flatMap(chat => chat.messages.filter(message => message.role === "user").map(text));
			t.check(
				users.some(message => message.endsWith("Probe after both refusals")) &&
					users.every(message => !message.includes("Reject this isolated objective")),
				"只有拒绝后的手工探针到达模型",
				users,
			);
		},
	),
);
