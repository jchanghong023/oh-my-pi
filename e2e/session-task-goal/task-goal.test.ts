import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	AUTHORIZATION,
	goalFixture,
	PRIMARY,
	REVIEWER,
	say,
	submit,
	toolCall,
	tools,
	UNATTENDED,
	users,
	verdict,
} from "./fixture";

const EXECUTING = "目标执行中";
const CHECKING = "监督验收中";
const PENDING = "待验收";
const PAUSED = "目标已暂停";
const COMPLETE = "目标已完成";
const NO_MODE = "/task-goal requires the /team or /vibe main session.";
const PHASE = /目标执行中|监督验收中|待验收|目标已暂停|目标已完成/;
const PASS = "The requested delivery is complete.";

export default [
	test("普通、计划和两种文档模式拒绝目标正文，活跃或暂停目标阻止进入计划", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		for (const [mode, banner] of [
			["", ""],
			["requirements", "/requirements mode enabled"],
			["solution", "/solution mode enabled"],
			["plan", "Plan mode enabled"],
		]) {
			if (mode) {
				await submit(ui, `/${mode}`);
				await ui.wait(banner!);
			}
			const warning = mode === "plan" ? "Exit plan mode first." : NO_MODE;
			const before = (await ui.screen()).split(warning).length;
			await submit(ui, `/task-goal set Rejected objective ${mode || "ordinary"}`);
			await t.wait(
				async () => (await ui.screen()).split(warning).length > before,
				`实际拒绝 ${mode || "普通"} 模式设置`,
			);
			t.equal(model.calls.length, 0);
			if (mode) {
				await submit(ui, `/${mode}`);
				await ui.wait(`${mode === "plan" ? "Plan" : `/${mode}`} mode disabled.`);
			}
		}
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Ship the import documentation.";
		await submit(ui, `/task-goal set ${objective}`);
		const active = await model.call(0, PRIMARY, objective);
		active.write({ content: "Preparing the import documentation." });
		await ui.wait(EXECUTING);
		await submit(ui, "/plan Do not start a plan while executing");
		await ui.wait("Exit task-goal first.");
		await ui.keys("ctrl+u");
		await ui.keys("escape");
		await ui.wait(PAUSED);
		const before = (await ui.screen()).split("Exit task-goal first.").length;
		await submit(ui, "/plan");
		await t.wait(
			async () => (await ui.screen()).split("Exit task-goal first.").length > before,
			"暂停的目标仍阻止计划模式",
		);
		await ui.keys("ctrl+u");
		t.equal(model.calls.length, 1);
		await submit(ui, "Continue the original documentation objective.");
		say(await model.call(1, PRIMARY, "Continue the original"), PASS);
		verdict(await model.call(2, REVIEWER, objective), "pass");
		await ui.wait(COMPLETE);
		await submit(ui, "/plan");
		await ui.wait("Exit vibe mode first.");
		await ui.keys("ctrl+u");
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode disabled.");
		await submit(ui, "/plan");
		const screen = await ui.wait(/Exit vibe mode first\.[\s\S]*Plan mode enabled\./);
		t.check(!screen.includes(COMPLETE), "退出支持模式清除完成状态", screen);
		t.equal(model.calls.length, 3);
	}),
	test("Team 原样交付多行目标，仅按本轮末条回复验收，缺项以普通用户消息续办", async (t: Context) => {
		const model = await goalFixture(t);
		await Bun.write(path.join(t.cwd, "evidence.txt"), "TOOL-EVIDENCE-281\n");
		const ui = await model.open();
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "Ordinary earlier conversation.");
		const baseline = await model.call(0, PRIMARY, "Ordinary earlier conversation.");
		say(baseline, "Previous reply should be ignored VW-172.");
		await ui.wait("Previous reply should be ignored VW-172.");
		const objective =
			"Prepare the import release.\nAcceptance: publish the notes.\nAcceptance: include the Linux migration example.";
		await submit(ui, `/task-goal set\n${objective}`);
		const setup = await model.call(1, PRIMARY, "Prepare the import release.");
		t.equal(users(setup).at(-1), objective);
		t.check(!tools(setup).includes("ask"), "主代理进行中无 ask", tools(setup));
		t.check(!setup.requestText.includes(UNATTENDED), "设定消息不添加无人值守指令", users(setup));
		setup.write({ content: "Interim report VW-173." });
		const during = await ui.wait(EXECUTING);
		t.check(during.includes("Acceptance: include the Linux migration example."), "多行设定原文显示在聊天区", during);
		t.equal(model.calls.length, 2);
		toolCall(setup, "read", { path: "evidence.txt" }, "call_read_evidence");
		const final = await model.call(2, PRIMARY, "TOOL-EVIDENCE-281");
		t.equal(model.calls.length, 3);
		const lastReply = "Release notes are ready; the migration example is missing.";
		say(final, lastReply);
		const review = await model.call(3, REVIEWER, lastReply);
		await ui.wait(CHECKING);
		t.check(review.requestText.includes(objective), "监督收到全部验收条件", review.requestText);
		for (const excluded of ["VW-172", "VW-173", "TOOL-EVIDENCE-281", "evidence.txt", UNATTENDED]) {
			t.check(!review.requestText.includes(excluded), `监督请求不包含 ${excluded}`, review.requestText);
		}
		t.equal(tools(review), []);
		const missing = "Add the missing Linux migration example to the release notes.";
		verdict(review, "continue", missing);
		const continued = await model.call(4, PRIMARY, missing);
		const continuation = users(continued).at(-1)!;
		t.check(
			continuation.startsWith(`${missing}\n\n`) && continuation.includes(UNATTENDED),
			"具体缺项在前，无人值守指令块在后，整条是 user",
			users(continued),
		);
		const expectedBlock = await Bun.file(
			path.join(t.root, "packages/coding-agent/src/prompts/goals/goal-autopilot-unattended.md"),
		).text();
		t.equal(continuation, `${missing}\n\n${expectedBlock}`);
		say(continued, PASS);
		const finalReview = await model.call(5, REVIEWER, PASS);
		t.check(
			!finalReview.requestText.includes(lastReply) && !finalReview.requestText.includes(missing),
			"第二次监督不重新读取第一次回复或判定",
			finalReview.requestText,
		);
		verdict(finalReview, "pass");
		await ui.wait(COMPLETE);
		const log = await model.journal();
		await t.wait(async () => (await log.read()).includes(UNATTENDED), "等待续办消息写入会话日志");
		const journal = await log.read();
		t.check(
			!journal.includes("Prepare the import release.") && !journal.includes('"customType":"task-goal"'),
			"目标原文和目标记录均不写 JSONL",
			journal,
		);
		t.check(
			journal.includes("Ordinary earlier conversation.") && journal.includes("TOOL-EVIDENCE-281"),
			"普通聊天和工具历史仍记录",
			journal,
		);
		await submit(ui, "Only check the completed Team tool roster.");
		const after = await model.call(6, PRIMARY, "Only check the completed Team tool roster.");
		t.equal(tools(after).includes("ask"), tools(baseline).includes("ask"));
		say(after, "Completed goal stays complete.");
		await ui.wait("Completed goal stays complete.");
		t.equal(model.calls.length, 7);
	}),
	test("Vibe 在运行中替换目标：只交付最后一次设置，只验收新目标", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const old = "First accepted objective QO-190.";
		const withdrawn = "Withdraw this undelivered objective QO-191.";
		const replacement = "Replacement objective QO-192.\nAcceptance: exact multiline body.";
		await submit(ui, `/task-goal set ${old}`);
		const first = await model.call(0, PRIMARY, old);
		first.write({ content: "Working on the first objective." });
		await ui.wait("Working on the first objective.");
		await submit(ui, `/task-goal set ${withdrawn}`, "ctrl+enter");
		await submit(ui, `/task-goal set ${replacement}`, "ctrl+enter");
		// A later local command gives the terminal a submission barrier before the first model stream ends.
		await submit(ui, "/plan");
		await ui.wait("Exit task-goal first.");
		say(first, "Old objective report QO-193.");
		const second = await model.call(1, PRIMARY, "Replacement objective QO-192.");
		t.equal(users(second).at(-1), replacement);
		t.check(!second.requestText.includes(withdrawn), "作废的未交付正文不进入模型", second.requestText);
		say(second, "Replacement delivery finished QO-194.");
		const review = await model.call(2, REVIEWER, "Replacement delivery finished QO-194.");
		t.check(
			review.requestText.includes(replacement) &&
				!review.requestText.includes(old) &&
				!review.requestText.includes("QO-193"),
			"验收只看替换目标与其回复",
			review.requestText,
		);
		verdict(review, "pass");
		const completed = await ui.wait(COMPLETE);
		t.check(!completed.includes(withdrawn), "撤销正文没有作为用户消息出现在聊天中", completed);
		t.equal(model.calls.length, 3);
	}),
	test("无法判定和没有本轮回复时停在待验收；请求授权仅发固定用户原文", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Deliver the local formatting change.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, objective), "An older report cannot satisfy a later empty turn.");
		say(await model.call(1, REVIEWER, objective), "[not a valid verdict]");
		await ui.wait(PENDING);
		await submit(ui, "Make an attempt with no report.");
		const noReply = await model.call(2, PRIMARY, "Make an attempt with no report.");
		await ui.wait(EXECUTING);
		noReply.write({}, "stop");
		let next = 3;
		// Empty main responses may go through the product's ordinary model-recovery policy.
		// Hold the same no-output condition through recovery without prescribing its retry count.
		while (true) {
			await t.wait(
				async () => model.calls.length > next || (await ui.screen()).includes(PENDING),
				"主代理空回复恢复结束，或请求下一次恢复",
			);
			if (model.calls.length <= next) break;
			const recovery = await model.call(next++, PRIMARY, "Make an attempt with no report.");
			recovery.write({}, "stop");
		}
		await submit(ui, "Report any remaining uncertainty.");
		say(await model.call(next++, PRIMARY, "Report any remaining uncertainty."), "I cannot confirm completion.");
		const conflicting = await model.call(next++, REVIEWER, "I cannot confirm completion.");
		say(conflicting, '{"kind":"pending","kind":"authorization"}');
		await ui.wait(PENDING);
		t.equal(model.calls.length, next);
		await submit(ui, "Continue and report any blockers.");
		say(
			await model.call(next++, PRIMARY, "Continue and report any blockers."),
			"Please confirm permission to proceed with this formatting change.",
		);
		const authorizationReview = await model.call(next++, REVIEWER, "Please confirm permission to proceed");
		t.check(
			!authorizationReview.requestText.includes("An older report"),
			"不借用旧轮回复",
			authorizationReview.requestText,
		);
		verdict(authorizationReview, "authorization");
		const continued = await model.call(next++, PRIMARY, AUTHORIZATION);
		t.equal(users(continued).at(-1), AUTHORIZATION);
		say(continued, PASS);
		verdict(await model.call(next, REVIEWER, PASS), "pass");
		await ui.wait(COMPLETE);
		const log = await model.journal();
		await t.wait(async () => (await log.read()).includes(AUTHORIZATION), "固定授权以普通用户消息持久化");
		t.check(!(await log.read()).includes(UNATTENDED), "固定授权不附带无人值守指令块", await log.read());
	}),
	...([false, true] as const).map(stop =>
		test(
			stop ? "Esc 停止验收，迟到缺项失效，主动用户轮次才恢复" : "新主代理轮次废弃在途监督旧判定",
			async (t: Context) => {
				const model = await goalFixture(t);
				const ui = await model.open();
				await submit(ui, "/vibe");
				await ui.wait("Vibe mode enabled.");
				const objective = "Deliver a local example for cancellation testing.";
				await submit(ui, `/task-goal set ${objective}`);
				say(await model.call(0, PRIMARY, objective), "The first round is ready for review.");
				const obsolete = await model.call(1, REVIEWER, "The first round is ready for review.");
				await ui.wait(CHECKING);
				if (stop) {
					await ui.keys("escape");
					await ui.wait(PAUSED);
				}
				await submit(ui, "Run a fresh user-directed delivery round.");
				const fresh = await model.call(2, PRIMARY, "Run a fresh user-directed delivery round.");
				await ui.wait(EXECUTING);
				verdict(obsolete, "continue", "STALE-CONTINUATION-269");
				t.equal(users(fresh).at(-1), "Run a fresh user-directed delivery round.");
				say(fresh, "New round review evidence 270.");
				const review = await model.call(3, REVIEWER, "New round review evidence 270.");
				t.check(
					review.requestText.includes(objective) && !review.requestText.includes("first round"),
					"保留内存目标并只验收最新一轮",
					review.requestText,
				);
				verdict(review, "pass");
				await ui.wait(COMPLETE);
				t.equal(model.calls.length, 4);
				t.check(
					model.calls.every(call => !call.requestText.includes("STALE-CONTINUATION-269")),
					"迟到缺项不会进入任何模型请求",
					model.calls.map(call => users(call)),
				);
			},
		),
	),
	test("清除使在途监督失效，重开会话保留普通聊天而不恢复目标", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "Persist ordinary conversation ZL-275.");
		say(await model.call(0, PRIMARY, "ZL-275"), "Restorable response ZL-276.");
		await ui.wait("Restorable response ZL-276.");
		const objective = "Ephemeral objective ZL-277.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(1, PRIMARY, objective), "Review this ephemeral delivery.");
		const review = await model.call(2, REVIEWER, objective);
		await ui.wait(CHECKING);
		await submit(ui, "/task-goal clear");
		const cleared = await ui.wait("Task goal cleared.");
		t.check(!PHASE.test(cleared), "清除后不再显示任何监督阶段", cleared);
		verdict(review, "continue", "STALE-RESUME-ZL-278");
		const journal = await model.journal();
		await ui.close();
		const resumed = await model.open(["--session", journal.file]);
		const screen = await resumed.wait("Restorable response ZL-276.");
		t.check(!PHASE.test(screen) && !screen.includes(objective), "重启只恢复普通历史、不恢复设定正文及监督", screen);
		await submit(resumed, "Ordinary resumed follow-up ZL-279.");
		say(await model.call(3, PRIMARY, "ZL-279"), "Resumed conversation is operational.");
		await resumed.wait("Resumed conversation is operational.");
		t.equal(model.calls.length, 4);
		const log = await journal.read();
		t.check(!log.includes(objective) && !log.includes("STALE-RESUME-ZL-278"), "日志不含目标或过期续办", log);
	}),
];
