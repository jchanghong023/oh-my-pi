import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { type Chat, provider, reply, text } from "../fast-exploration/provider";

export default [
	test(
		"无人值守目标的删除确认不被续跑打断，取消后从新空闲窗口继续",
		async (t: Context) => {
			const requests: { at: number; chat: Chat }[] = [];
			const next = Promise.withResolvers<void>();
			const objective = "Observe the confirmation boundary";
			const fixture = await provider(t, chat => {
				const index = requests.push({ at: Date.now(), chat });
				if (index === 2) next.resolve();
				return reply(`CONFIRM-BOUNDARY-${index}`);
			});
			const ui = await terminal(t, fixture.args, { env: fixture.env, cols: 133, rows: 52 });
			await ui.wait(/⬢ fixture/);
			await ui.type(`/goal-autopilot ${objective}`);
			await ui.keys("enter");
			await ui.wait("CONFIRM-BOUNDARY-1");
			await ui.type("/goal-autopilot drop");
			await ui.keys("enter");
			await ui.wait("Drop goal?");
			// Observe the full, real independent-process timer while the actual modal owns input.
			const interrupted = await Promise.race([next.promise.then(() => true), Bun.sleep(10_800).then(() => false)]);
			t.equal(interrupted, false);
			t.check(
				(await ui.screen()).includes("Drop goal?"),
				"原确认框仍在等待，不被模型输出或续跑替换",
				await ui.screen(),
			);
			const dismissed = Date.now();
			await ui.keys("esc");
			await t.wait(async () => !(await ui.screen()).includes("Drop goal?"), "取消真实确认框而不删除目标");
			await ui.wait("CONFIRM-BOUNDARY-2", 16_000);
			t.equal(requests.length, 2);
			t.check(
				requests[1].at - dismissed >= 9_950 &&
					requests[1].chat.messages.some(message => message.role === "user" && text(message).includes(objective)),
				"取消后从新的十秒空闲窗口续跑原目标，而非补发过期 tick",
				{ dismissed, next: requests[1].at },
			);
		},
		{ timeoutMs: 40_000 },
	),
];
