import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	goalFixture,
	PRIMARY,
	REVIEWER,
	say,
	submit,
	toolCall,
	UNATTENDED,
	users,
	verdict,
} from "../session-task-goal/fixture";

const WAITING = "A waiting goal with no automatic delivery QB-661.";

export default [
	test("工具步骤中的目标排队不混入普通 /queue 消息和监督请求", async (t: Context) => {
		const model = await goalFixture(t);
		const gatePath = path.join(t.cwd, "tool-release.txt");
		const fixture = path.join(t.cwd, "tool-gate.ts");
		await Bun.write(path.join(t.cwd, "input.txt"), "Actual read tool output QB-662.\n");
		// Observe a real host tool waiting at its public approval hook, without replacing read.
		await Bun.write(
			fixture,
			`export default function (pi) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "read" || event.input.path !== "input.txt") return;
		ctx.ui.setStatus("test-read-waiting", "Waiting at test read boundary");
		const file = Bun.file(${JSON.stringify(gatePath)});
		while (!ctx.signal?.aborted && !(await file.exists())) await Bun.sleep(20);
		ctx.ui.setStatus("test-read-waiting", undefined);
	});
}`,
		);
		const ui = await model.open(["--trusted-extension", fixture]);
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		const objective = "Handle the current read work QB-660.";
		await submit(ui, `/task-goal set ${objective}`);
		toolCall(await model.call(0, PRIMARY, objective), "read", { path: "input.txt" }, "call_boundary_read");
		try {
			await ui.wait("Waiting at test read boundary");
			await submit(ui, `/goal-queue ${WAITING}`);
			await ui.wait("Queued goal #1.");
			await submit(ui, "/queue Regular message for the current work QB-663.");
			t.equal(model.calls.length, 1);
		} finally {
			await Bun.write(gatePath, "release");
		}
		const readResult = await model.call(1, PRIMARY, "Actual read tool output QB-662.");
		t.check(!readResult.requestText.includes(WAITING), "真实读工具回合不含等待目标", readResult.requestText);
		if (users(readResult).at(-1) === "Regular message for the current work QB-663.") {
			say(readResult, "Regular queued message received during this turn.");
		} else {
			say(readResult, "Read finished; ordinary message follow-up can now be handled.");
			const ordinary = await model.call(2, PRIMARY, "Regular message for the current work QB-663.");
			t.equal(users(ordinary).at(-1), "Regular message for the current work QB-663.");
			say(ordinary, "Regular queued message received during this turn.");
		}
		const reviewIndex = users(readResult).at(-1) === "Regular message for the current work QB-663." ? 2 : 3;
		const review = await model.call(reviewIndex, REVIEWER, "Regular queued message received during this turn.");
		t.check(
			review.requestText.includes(objective) && !review.requestText.includes(WAITING),
			"监督只验收当前目标，不收到排队目标",
			review.requestText,
		);
		verdict(review, "pending");
		await ui.wait("待验收");
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${WAITING}`);
		const log = await (await model.journal()).read();
		t.check(log.includes("QB-663") && !log.includes(WAITING), "普通 /queue 有用户日志，等待目标没有", log);
	}),
	test(
		"无人值守等待期间追加目标会为当前目标重新计时，草稿和暂停不启动队首",
		async (t: Context) => {
			const model = await goalFixture(t);
			const ui = await model.open();
			const current = "Finish only the unattended example AU-660.";
			await submit(ui, `/goal-autopilot ${current}`);
			say(await model.call(0, PRIMARY, current), "A will need a continuation turn.");
			await ui.wait("A will need a continuation turn.");
			const initialIdle = performance.now();
			// Cross part of the real 10s time window so failure to re-arm is observably too early.
			await t.wait(() => performance.now() - initialIdle >= 3_000, "A 的无人值守窗口已过去三秒");
			t.equal(model.calls.length, 1);
			const commandAt = performance.now();
			await submit(ui, `/goal-queue ${WAITING}`);
			await ui.wait("Queued goal #1.");
			const continuation = await model.call(1, PRIMARY, current);
			const elapsed = performance.now() - commandAt;
			t.check(elapsed >= 9_800, "追加后为 A 重新等待至少十秒（允许 200ms 时钟误差）", elapsed);
			t.check(
				continuation.requestText.includes(UNATTENDED) && !continuation.requestText.includes(WAITING),
				"续跑仍针对 A 而非队首",
				continuation.requestText,
			);
			say(continuation, "A continued; still not complete.");
			await ui.wait("A continued; still not complete.");
			await submit(ui, "/goal pause");
			await ui.wait("Goal mode paused.");
			await submit(ui, "/goal-queue");
			await ui.wait(`1. ${WAITING}`);
			const pauseAt = performance.now();
			const draft = "Leave this draft unsent while A is paused.";
			await ui.paste(draft);
			await ui.wait(draft);
			await t.wait(() => performance.now() - pauseAt >= 10_050, "暂停并保留草稿，经过完整续跑窗口");
			t.equal(model.calls.length, 2);
			t.check((await ui.screen()).includes(draft), "自动队列未触碰暂停期间草稿", await ui.screen());
		},
		{ timeoutMs: 42_000 },
	),
	test("取消丢弃保持队列，确认丢弃后普通目标的等待批次失效", async (t: Context) => {
		const model = await goalFixture(t, { goal: { continuationModes: [] } });
		const ui = await model.open();
		await submit(ui, "/goal Prepare an ordinary removable objective.");
		say(await model.call(0, PRIMARY, "ordinary removable objective"), "This objective is not yet completed.");
		await ui.wait("This objective is not yet completed.");
		await submit(ui, `/goal-queue ${WAITING}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, "/goal drop");
		await ui.wait("Drop goal?");
		await ui.keys("left");
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Drop goal?"), "取消丢弃确认");
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${WAITING}`);
		await submit(ui, "/goal drop");
		await ui.wait("Drop goal?");
		await ui.keys("enter");
		await ui.wait("Goal dropped.");
		await submit(ui, "/goal-queue");
		await ui.wait("Goal queue is empty.");
		t.equal(model.calls.length, 1);
	}),
	test("预算耗尽保留队首，调高预算后仍须完成 A 才接力", async (t: Context) => {
		const model = await goalFixture(t, { goal: { continuationModes: [] } });
		const ui = await model.open();
		const objective = "Finish A within a controlled token budget BUD-190.";
		await submit(ui, `/goal ${objective}`);
		const a = await model.call(0, PRIMARY, objective);
		await submit(ui, `/goal-queue ${WAITING}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, "/goal budget 1");
		await ui.wait("Goal budget set to 1.");
		say(a, "A did not complete under the first token budget.");
		const journal = await model.journal();
		await t.wait(async () => (await journal.read()).includes('"status":"budget-limited"'), "会话确实记录预算耗尽");
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${WAITING}`);
		t.equal(model.calls.length, 1);
		await submit(ui, "/goal budget 10000");
		await ui.wait("Goal budget set to 10000.");
		t.equal(model.calls.length, 1);
		await submit(ui, "Complete A after increasing its budget.");
		const finishing = await model.call(1, PRIMARY, "Complete A after increasing");
		t.check(!finishing.requestText.includes(WAITING), "调预算后仍继续 A，没有提前接力", finishing.requestText);
		toolCall(finishing, "goal", { op: "complete" }, "call_complete_budget");
		say(await model.call(2, PRIMARY, "Status: complete"), "A now completed after the budget increase.");
		const b = await model.call(3, PRIMARY, WAITING);
		t.equal(users(b).at(-1), WAITING);
	}),
	test("同一终端切换并返回原会话不恢复队列，取消会话选择仍保留", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Pending target in original session SW-710.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, objective), "Original session transcript SW-711.");
		verdict(await model.call(1, REVIEWER, objective), "pending");
		await ui.wait("待验收");
		await submit(ui, `/goal-queue ${WAITING}`);
		await ui.wait("Queued goal #1.");
		const journal = await model.journal();
		await submit(ui, "/resume");
		await ui.wait("Resume Session");
		await ui.keys("escape");
		await t.wait(async () => !(await ui.screen()).includes("Resume Session"), "会话选择已取消");
		await ui.wait("待验收");
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${WAITING}`);
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes("SW-711"), "新会话替换原会话转录");
		const id = path.basename(journal.file, ".jsonl").split("_").at(-1)!;
		await submit(ui, `/resume ${id}`);
		const original = await ui.wait("Original session transcript SW-711.");
		t.check(!original.includes("待验收"), "回到原会话不恢复监督阶段", original);
		await submit(ui, "/goal-queue");
		await ui.wait("Goal queue is empty.");
		t.equal(model.calls.length, 2);
	}),
	test("历史切换因分支摘要服务报错而失败时不改原分支、目标和队列", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "Create a baseline for history failure.");
		say(await model.call(0, PRIMARY, "Create a baseline for history failure."), "FAILURE-ANCHOR-901");
		await ui.wait("FAILURE-ANCHOR-901");
		const objective = "Keep the current target when history navigation fails HFAIL-903.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(1, PRIMARY, objective), "The original branch still has unfinished work HFAIL-904.");
		verdict(await model.call(2, REVIEWER, "HFAIL-904"), "pending");
		await ui.wait("待验收");
		await submit(ui, "Add an ordinary message to the current branch HFAIL-905.");
		say(await model.call(3, PRIMARY, "HFAIL-905"), "Current branch evidence HFAIL-906.");
		verdict(await model.call(4, REVIEWER, "HFAIL-906"), "pending");
		await ui.wait("待验收");
		await submit(ui, `/goal-queue ${WAITING}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, "/tree");
		await ui.wait("Session Tree");
		await ui.type("FAILURE-ANCHOR-901");
		await ui.wait(/Search: FAILURE-ANCHOR-901/);
		await ui.keys("shift+enter");
		const summary = await model.call(5, PRIMARY, "HFAIL-905");
		summary.fail();
		const failure = await ui.wait("Loopback provider rejected the request.");
		t.check(
			failure.includes("Current branch evidence HFAIL-906.") && failure.includes("待验收"),
			"历史摘要报错后保留原分支及目标阶段",
			failure,
		);
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${WAITING}`);
		await submit(ui, "Continue on the unchanged history branch HFAIL-907.");
		const continuing = await model.call(6, PRIMARY, "HFAIL-907");
		t.check(
			continuing.requestText.includes("HFAIL-905") &&
				continuing.requestText.includes("HFAIL-906") &&
				!continuing.requestText.includes(WAITING),
			"真实后续请求仍沿原分支，未投递等待项",
			continuing.requestText,
		);
		say(continuing, "Original target now has new evidence HFAIL-908.");
		const review = await model.call(7, REVIEWER, "HFAIL-908");
		t.check(
			review.requestText.includes(objective) && !review.requestText.includes(WAITING),
			"失败后独立监督仍只核验旧批次当前目标",
			review.requestText,
		);
		verdict(review, "pending");
		await ui.wait("待验收");
		t.equal(model.calls.length, 8);
	}),
	test("取消历史导航保留等待项，切换历史并返回后不恢复主会话目标或队列", async (t: Context) => {
		const model = await goalFixture(t, { branchSummary: { enabled: false } });
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "Create a baseline branch anchor.");
		say(await model.call(0, PRIMARY, "Create a baseline branch anchor."), "BRANCH-ANCHOR-901");
		await ui.wait("BRANCH-ANCHOR-901");
		await submit(ui, "/task-goal set Finish the temporary historical target.");
		say(await model.call(1, PRIMARY, "temporary historical target"), "BRANCH-RETURN-902");
		const review = await model.call(2, REVIEWER, "BRANCH-RETURN-902");
		verdict(review, "pending");
		await ui.wait("待验收");
		await submit(ui, `/goal-queue ${WAITING}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, "/tree");
		await ui.wait("Session Tree");
		await ui.keys("escape");
		await t.wait(async () => !(await ui.screen()).includes("Session Tree"), "取消历史选择器");
		await submit(ui, "/goal-queue");
		const retained = await ui.wait(`1. ${WAITING}`);
		t.check(retained.includes("待验收"), "取消历史选择器保留目标和原队列", retained);
		await submit(ui, "/tree");
		await ui.wait("Session Tree");
		await ui.type("BRANCH-ANCHOR-901");
		await ui.wait(/Search: BRANCH-ANCHOR-901/);
		await ui.keys("enter");
		await ui.wait("Navigated to selected point");
		await submit(ui, "/tree");
		await ui.wait("Session Tree");
		await ui.type("BRANCH-RETURN-902");
		await ui.wait(/Search: BRANCH-RETURN-902/);
		await ui.keys("enter");
		await ui.wait("Navigated to selected point");
		await submit(ui, "/goal-queue");
		const empty = await ui.wait("Goal queue is empty.");
		t.check(
			!empty.includes("待验收") && empty.includes("BRANCH-RETURN-902"),
			"回到原历史仍能查看旧回复，但不恢复内存状态",
			empty,
		);
		t.equal(model.calls.length, 3);
	}),
];
