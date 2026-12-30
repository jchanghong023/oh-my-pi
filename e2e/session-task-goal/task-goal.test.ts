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
const PAUSED = "目标已暂停";
const COMPLETE = "目标已完成";
const PHASE = /目标执行中|监督验收中|待验收|目标已暂停|目标已完成/;
const PASS = "The requested delivery is complete.";

export default [
	test("Team 原样交付多行目标，仅按本轮末条回复验收，缺项以普通用户消息续办", async (t: Context) => {
		const model = await goalFixture(t);
		await Bun.write(path.join(t.cwd, "evidence.txt"), "TOOL-EVIDENCE-281\n");
		const ui = await model.open();
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "Which import formats are supported?");
		const baseline = await model.call(0, PRIMARY, "Which import formats are supported?");
		say(baseline, "CSV and JSON are supported.");
		await ui.wait("CSV and JSON are supported.");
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
		for (const excluded of ["CSV and JSON", "VW-173", "TOOL-EVIDENCE-281", "evidence.txt", UNATTENDED]) {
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
			journal.includes("Which import formats are supported?") && journal.includes("TOOL-EVIDENCE-281"),
			"普通聊天和工具历史仍记录",
			journal,
		);
	}),
	test("Vibe 暂停目标后主动继续，确认请求由监督授权续办", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Draft release notes for the CSV importer.";
		await submit(ui, "/task-goal set " + objective);
		const work = await model.call(0, PRIMARY, objective);
		work.write({ content: "Drafting the release notes." });
		await ui.wait(EXECUTING);
		await ui.keys("escape");
		await ui.wait(PAUSED);
		const resume = "Continue with a short migration guide for Windows users.";
		await submit(ui, resume);
		say(await model.call(1, PRIMARY, resume), "Should I include a PowerShell example?");
		const review = await model.call(2, REVIEWER, objective);
		t.check(
			review.requestText.includes("Should I include a PowerShell example?"),
			"恢复后验收原目标和最新回复",
			review.requestText,
		);
		verdict(review, "authorization");
		const continued = await model.call(3, PRIMARY, AUTHORIZATION);
		t.equal(users(continued).at(-1), AUTHORIZATION);
		say(continued, "CSV importer release notes and the Windows migration guide with a PowerShell example are ready.");
		verdict(await model.call(4, REVIEWER, objective), "pass");
		await ui.wait(COMPLETE);
		const log = await model.journal();
		await t.wait(async () => (await log.read()).includes(AUTHORIZATION), "固定授权以普通用户消息持久化");
		t.check(!(await log.read()).includes(UNATTENDED), "固定授权不附带无人值守指令块", await log.read());
		await submit(ui, "/vibe");
		const screen = await ui.wait("Vibe mode disabled.");
		t.check(!screen.includes(COMPLETE), "退出模式清除完成状态", screen);
	}),
	test("清除监督目标，重开会话保留普通聊天而不恢复目标", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "What is the default delimiter for CSV imports?");
		say(await model.call(0, PRIMARY, "default delimiter"), "The default delimiter is a comma.");
		await ui.wait("The default delimiter is a comma.");
		const objective = "Prepare a short CSV import guide.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(1, PRIMARY, objective), "The import guide is ready.");
		await model.call(2, REVIEWER, objective);
		await ui.wait(CHECKING);
		await submit(ui, "/task-goal clear");
		const cleared = await ui.wait("Task goal cleared.");
		t.check(!PHASE.test(cleared), "清除后不再显示任何监督阶段", cleared);
		const journal = await model.journal();
		await ui.close();
		const resumed = await model.open(["--session", journal.file]);
		const screen = await resumed.wait("The default delimiter is a comma.");
		t.check(!PHASE.test(screen) && !screen.includes(objective), "重启只恢复普通历史、不恢复设定正文及监督", screen);
	}),
];
