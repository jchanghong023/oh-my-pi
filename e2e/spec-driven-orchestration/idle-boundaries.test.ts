import { type Context, test } from "../helpers/suite";
import { goalFixture, PRIMARY, say, submit } from "../session-task-goal/fixture";

export default [
	test("撤回同文普通消息不停止 LoopN，撤回循环首条后不跳到下一条", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "Keep this reply open LD-801");
		const original = await model.call(0, PRIMARY, "LD-801");
		original.write({ content: "Streaming LD-802" });
		await ui.wait("Streaming LD-802");
		const first = "Check LD-803";
		await submit(ui, `/loopn "${first}" "Publish LD-804"`, "ctrl+enter");
		await ui.wait("LoopN · 1/2");
		await submit(ui, first, "ctrl+enter");
		await t.wait(async () => (await ui.screen()).split(first).length >= 3, "两条同文消息均已显示");
		await ui.keys("alt+up");
		const ordinary = await ui.wait("Restored last queued message to editor");
		t.check(ordinary.includes("LoopN · 1/2"), "先撤回同文普通消息，循环不受影响", ordinary);
		await ui.keys("ctrl+u");
		await ui.keys("alt+up");
		await t.wait(async () => !(await ui.screen()).includes("LoopN ·"), "循环项尚未执行时撤回会终止轮转");
		await ui.wait(first);
		await ui.keys("ctrl+u");
		say(original, " Finished LD-805.");
		await ui.wait("Finished LD-805.");
		await submit(ui, "Independent request LD-806");
		const next = await model.call(1, PRIMARY, "LD-806");
		t.check(!/LD-803|LD-804/.test(next.requestText), "没有执行被撤回的循环及其后续指令", next.requestText);
	}),
	test(
		"无人值守目标在后台推测压缩结束后重新等待十秒",
		async (t: Context) => {
			const model = await goalFixture(t, {
				compaction: {
					enabled: true,
					asyncEnabled: true,
					thresholdTokens: 25_000,
					keepRecentTokens: 1,
					methodOrder: ["soft"],
				},
			});
			const ui = await model.open();
			await submit(ui, `Historical evidence BG-901. ${"Older context. ".repeat(70)}`);
			say(await model.call(0, PRIMARY, "BG-901"), "Earlier report BG-902.");
			await ui.wait("Earlier report BG-902.");
			await submit(ui, "/goal-autopilot Finish checking BG-903.");
			const work = await model.call(1, PRIMARY, "BG-903");
			work.write({ content: "Progress BG-904." }, "stop", 22_000);
			await ui.wait("Progress BG-904.");
			// Keeping only the last reply splits the turn. History and turn prefix are summarized concurrently.
			await t.wait(() => model.calls.length >= 4, "历史和本轮前缀分别进入推测压缩");
			const parts = model.calls.slice(2, 4);
			const summary = parts.find(call => call.requestText.includes("BG-901"));
			const prefix = parts.find(call => call !== summary && call.requestText.includes("BG-903"));
			t.check(
				summary && prefix,
				"两个压缩请求分别包含历史和当前目标",
				parts.map(call => call.requestText),
			);
			t.equal(summary.body.model, PRIMARY);
			t.equal(prefix.body.model, PRIMARY);
			say(prefix, "Active objective summarized BG-906.");
			// The CLI owns the real ten-second timer in a separate process. Hold its summary across part of that interval.
			await Bun.sleep(3_000);
			say(summary, "Earlier evidence summarized BG-905.");
			const brief = await model.call(4, PRIMARY, "BG-905");
			t.check(brief.requestText.includes("BG-906"), "短摘要收到两段压缩结果", brief.requestText);
			const released = performance.now();
			say(brief, "Evidence summary.");
			await t.wait(() => model.calls.length >= 6, "压缩结束后自动恢复无人值守目标", 16_000);
			const elapsed = performance.now() - released;
			t.check(elapsed >= 10_000, "压缩期间不消耗空闲等待时间", elapsed);
			await model.call(5, PRIMARY, "BG-903");
		},
		{ timeoutMs: 40_000 },
	),
];
