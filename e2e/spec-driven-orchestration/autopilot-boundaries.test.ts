import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test(
		"十秒内打字再删空不会复活已取消的自动续跑，显式恢复产生新一轮",
		async (t: Context) => {
			const requests: Chat[] = [];
			const secondRequest = Promise.withResolvers<void>();
			const fixture = await provider(t, chat => {
				requests.push(chat);
				if (requests.length === 2) secondRequest.resolve();
				return reply(`TIMER-REPLY-${requests.length}`);
			});
			const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 48 });
			await ui.wait(/⬢ fixture/);
			async function submit(input: string) {
				await ui.type(input);
				await ui.keys("enter");
			}
			await submit("/goal-autopilot Investigate the timer fixture");
			await ui.wait("TIMER-REPLY-1");
			await ui.type("z");
			await ui.keys("backspace");
			t.step("观察跨越十秒实际截止点时是否出现意外请求");
			// The independent CLI owns this timer. Observe the real deadline without altering its clock.
			const fired = await Promise.race([
				secondRequest.promise.then(() => true),
				Bun.sleep(10_800).then(() => false),
			]);
			t.equal(fired, false);
			await submit("/goal-autopilot pause");
			await ui.wait("Goal mode paused.");
			await submit("/goal-autopilot resume");
			await ui.wait("TIMER-REPLY-2", 16_000);
			t.equal(requests.length, 2);
			t.check(
				requests[1].messages.some(
					message => message.role === "user" && text(message).includes("Investigate the timer fixture"),
				),
				"恢复的是原目标续跑，而非已删除的输入",
				requests[1].messages,
			);
		},
		{ timeoutMs: 40_000 },
	),

	...([true, false] as const).map(selected =>
		test(`ask ${selected ? "原先选中" : "原先未选中"}时，续跑模式暂停、恢复、替换和删除只撤销自己的限制`, async t => {
			const requests: Chat[] = [];
			const fixture = await provider(
				t,
				chat => {
					requests.push(chat);
					return reply(`ASK-PROBE-${requests.length}`);
				},
				{ goal: { continuationModes: [] } },
			);
			const ui = await terminal(t, [...fixture.args, "--tools", selected ? "read,ask" : "read"], {
				env: fixture.env,
				rows: 48,
			});
			await ui.wait(/⬢ fixture/);
			async function submit(input: string) {
				await ui.type(input);
				await ui.keys("enter");
			}
			async function probe(input: string, nth: number, allowed: boolean) {
				await submit(input);
				await ui.wait(`ASK-PROBE-${nth}`);
				t.equal(requests.length, nth);
				t.equal(tools(requests[nth - 1]).includes("ask"), allowed);
			}
			await probe("No goal yet", 1, selected);
			await probe("/goal-autopilot Original ask fixture", 2, false);
			await submit("/goal-autopilot pause");
			await ui.wait("Goal mode paused.");
			await probe("Manual prompt while paused", 3, selected);
			await submit("/goal-autopilot resume");
			await ui.wait("Goal mode resumed.");
			await probe("Manual prompt after resuming", 4, false);
			await probe("/goal-autopilot set Replace with unattended fixture", 5, false);
			await probe("/goal set Replace with attended fixture", 6, selected);
			await probe("/goal-autopilot set Unattended fixture to drop", 7, false);
			await submit("/goal-autopilot drop");
			await ui.wait("Drop goal?");
			await ui.keys("enter");
			await ui.wait("Goal dropped.");
			await probe("Manual prompt after dropping", 8, selected);
		}),
	),
];
