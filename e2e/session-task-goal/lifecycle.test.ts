import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { AUTHORIZATION, goalFixture, PRIMARY, REVIEWER, say, submit, toolCall, tools, users, verdict } from "./fixture";

export default [
	...([false, true] as const).map(reported =>
		test(
			reported
				? "末条回复报告权限拒绝，授权续办仍不能代替第二次真实权限审批"
				: "真实工具审批期间不验收，拒绝仅在工具结果中不触发授权续办",
			async (t: Context) => {
				const model = await goalFixture(t);
				const fixture = path.join(t.cwd, "approval.ts");
				await Bun.write(path.join(t.cwd, "protected-example.txt"), "PROTECTED-FILE-CONTENTS-193");
				// Public extension permission boundary; the real read tool still runs only if approved.
				await Bun.write(
					fixture,
					`export default function (pi) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "read" || event.input.path !== "protected-example.txt") return;
		const approved = await ctx.ui.confirm("Approve fixture file read?", "Read one isolated fixture file");
		if (!approved) return { block: true, reason: "READ-DENIED-BY-USER-194" };
	});
}`,
				);
				const ui = await model.open(["--trusted-extension", fixture]);
				await submit(ui, "/vibe");
				await ui.wait("Vibe mode enabled.");
				const objective = "Report evidence approval without bypassing permission.";
				await submit(ui, `/task-goal set ${objective}`);
				const start = await model.call(0, PRIMARY, objective);
				toolCall(start, "read", { path: "protected-example.txt" }, "call_protected_file");
				await ui.wait("Approve fixture file read?");
				t.equal(model.calls.length, 1);
				await ui.keys("escape");
				const report = await model.call(1, PRIMARY, "READ-DENIED-BY-USER-194");
				t.check(
					!report.requestText.includes("PROTECTED-FILE-CONTENTS-193"),
					"拒绝后真实读工具未泄露文件",
					report.requestText,
				);
				const final = reported
					? "Required evidence could not be read because permission was denied."
					: "The public documentation is ready.";
				say(report, final);
				const review = await model.call(2, REVIEWER, final);
				t.check(
					!review.requestText.includes("READ-DENIED-BY-USER-194"),
					"独立验收没有收到工具拒绝结果",
					review.requestText,
				);
				if (reported) {
					verdict(review, "authorization");
					const retry = await model.call(3, PRIMARY, AUTHORIZATION);
					t.equal(users(retry).at(-1), AUTHORIZATION);
					toolCall(retry, "read", { path: "protected-example.txt" }, "call_protected_file_again");
					await ui.wait("Approve fixture file read?");
					t.equal(model.calls.length, 4);
					await ui.keys("escape");
					const rejected = await model.call(4, PRIMARY, "READ-DENIED-BY-USER-194");
					t.check(
						!rejected.requestText.includes("PROTECTED-FILE-CONTENTS-193"),
						"授权续办未绕过第二次权限拒绝",
						rejected.requestText,
					);
					say(rejected, "Public documentation complete independently of private file.");
					verdict(
						await model.call(5, REVIEWER, "Public documentation complete independently of private file."),
						"pass",
					);
				} else {
					verdict(review, "pass");
				}
				await ui.wait("目标已完成");
				t.equal(model.calls.length, reported ? 6 : 3);
				const log = await (await model.journal()).read();
				t.equal(log.includes(AUTHORIZATION), reported);
				t.check(!log.includes("PROTECTED-FILE-CONTENTS-193"), "会话记录没有未经批准的文件内容", log);
			},
		),
	),
	...([false, true] as const).map(drop =>
		test(
			drop ? "监督服务报错后只停在待验收，不擅自重试或续办" : "监督服务不返回时超时停在待验收，不擅自重试或续办",
			async (t: Context) => {
				const model = await goalFixture(t);
				const ui = await model.open();
				await submit(ui, "/vibe");
				await ui.wait("Vibe mode enabled.");
				const objective = "Review ends when the loopback service never responds TM-300.";
				await submit(ui, `/task-goal set ${objective}`);
				say(await model.call(0, PRIMARY, objective), "Deliverable awaiting reviewer response.");
				const hung = await model.call(1, REVIEWER, objective);
				await ui.wait("监督验收中");
				if (drop) hung.fail();
				// The acceptance timeout is the subject of the stalled branch; no fake clocks in the OMP process.
				await ui.wait("待验收", drop ? 5_000 : 34_000);
				t.equal(model.calls.length, 2);
				if (!drop) verdict(hung, "continue", "LATE-AFTER-TIMEOUT-TM-301");
				await submit(ui, "/task-goal clear");
				const cleared = await ui.wait("Task goal cleared.");
				t.check(!/LATE-AFTER-TIMEOUT-TM-301|目标已完成|监督验收中/.test(cleared), "拒用超时后迟到的判定", cleared);
				t.equal(model.calls.length, 2);
			},
			{ timeoutMs: drop ? 30_000 : 42_000 },
		),
	),
	test("中途结束仍有宿主续跑时不验收，只验收最终停下的回复", async (t: Context) => {
		const model = await goalFixture(t);
		const fixture = path.join(t.cwd, "continuation.ts");
		await Bun.write(
			fixture,
			`export default function (pi) {
	let first = true;
	pi.on("session_stop", () => {
		if (!first) return;
		first = false;
		return { continue: true, additionalContext: "HOST-CONTINUATION-982" };
	});
}`,
		);
		const ui = await model.open(["--trusted-extension", fixture]);
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Deliver the exact final continuation report.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, objective), "Intermediate report ST-801.");
		const continuation = await model.call(1, PRIMARY, "HOST-CONTINUATION-982");
		continuation.write({ content: "Final continuation report ST-802." });
		await ui.wait("Final continuation report ST-802.");
		t.equal(model.calls.length, 2);
		continuation.write({}, "stop");
		const review = await model.call(2, REVIEWER, "Final continuation report ST-802.");
		t.check(
			review.requestText.includes(objective) && !review.requestText.includes("ST-801"),
			"中途结束的回复不参与验收",
			review.requestText,
		);
		verdict(review, "pass");
		await ui.wait("目标已完成");
		t.equal(model.calls.length, 3);
	}),
	test("监督按阶段限制用户已选 ask，后台通知不解除暂停，只有用户新轮次重启验收", async (t: Context) => {
		const model = await goalFixture(t);
		const fixture = path.join(t.cwd, "background.ts");
		await Bun.write(
			fixture,
			`export default function (pi) {
	pi.registerCommand("fixture-enable-ask", {
		description: "Enable the built-in ask tool for this session",
		async handler(_args, ctx) {
			await pi.setActiveTools([...pi.getActiveTools(), "ask"]);
			ctx.ui.notify("Ask enabled for the fixture session.");
		}
	});
	pi.registerCommand("fixture-notify", {
		description: "Deliver a synthetic worker notification",
		async handler() {
			await pi.sendUserMessage("Background worker update BK-881.", { attribution: "agent" });
		}
	});
}`,
		);
		const ui = await model.open(["--trusted-extension", fixture]);
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "/fixture-enable-ask");
		await ui.wait("Ask enabled for the fixture session.");
		await submit(ui, "Check the user-selected roster before setting a goal.");
		const baseline = await model.call(0, PRIMARY, "Check the user-selected roster");
		t.check(tools(baseline).includes("ask"), "用户已在无目标的 Vibe 选用 ask，实际模型收到它", tools(baseline));
		say(baseline, "Initial tool roster checked.");
		await ui.wait("Initial tool roster checked.");
		const objective = "Original objective retained through pause BK-880.";
		await submit(ui, `/task-goal set ${objective}`);
		const execution = await model.call(1, PRIMARY, objective);
		t.check(!tools(execution).includes("ask"), "目标进行中从真实主代理请求移除已选 ask", tools(execution));
		say(execution, "Review the original work.");
		const obsolete = await model.call(2, REVIEWER, objective);
		await ui.wait("监督验收中");
		await ui.keys("escape");
		await ui.wait("目标已暂停");
		verdict(obsolete, "pass");
		await submit(ui, "/fixture-notify");
		const notification = await model.call(3, PRIMARY, "Background worker update BK-881.");
		t.check(tools(notification).includes("ask"), "暂停后恢复用户原本选用的 ask", tools(notification));
		say(notification, "Background update handled without goal resumption.");
		const background = await ui.wait("Background update handled without goal resumption.");
		t.check(background.includes("目标已暂停"), "后台通知及其回复不能解除暂停", background);
		t.equal(model.calls.length, 4);
		await Bun.write(path.join(t.cwd, "resume.txt"), "Resume evidence BK-884.");
		await submit(ui, "/force:ask");
		await ui.wait("Next turn forced to use ask.");
		await submit(ui, "User starts a new round BK-882.");
		const resumed = await model.call(4, PRIMARY, "User starts a new round BK-882.");
		await ui.wait("目标执行中");
		toolCall(resumed, "read", { path: "resume.txt" }, "call_read_on_resume");
		const followUp = await model.call(5, PRIMARY, "Resume evidence BK-884.");
		t.check(
			tools(followUp).includes("read") && followUp.body.tool_choice !== "none",
			"恢复时失效的强制提问不会禁用下一轮工具",
			followUp.body.tool_choice,
		);
		say(followUp, "New user-directed work has finished BK-883.");
		const review = await model.call(6, REVIEWER, "BK-883");
		t.check(
			review.requestText.includes(objective) && !review.requestText.includes("BK-881"),
			"恢复验收使用原目标，只看用户新轮次",
			review.requestText,
		);
		verdict(review, "pass");
		await ui.wait("目标已完成");
		await submit(ui, "Check the selected roster after the completed goal.");
		const completed = await model.call(7, PRIMARY, "Check the selected roster after the completed goal.");
		t.check(tools(completed).includes("ask"), "完成后恢复用户原本选用的 ask", tools(completed));
		say(completed, "Completed tool roster checked.");
		await ui.wait("Completed tool roster checked.");
		t.check(!tools(resumed).includes("ask"), "主动恢复目标后，第一个实际模型请求应重新屏蔽 ask", tools(resumed));
	}),
	test("旧目标条目和旧用户聊天仍可读取，打开旧会话不恢复监督也不重写日志", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const legacyText = "Legacy setup chat LG-231.";
		await submit(ui, legacyText);
		say(await model.call(0, PRIMARY, legacyText), "Legacy assistant response LG-232.");
		await ui.wait("Legacy assistant response LG-232.");
		const journal = await model.journal();
		await ui.close();
		const base = await journal.read();
		const previous = base
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line) as { id?: string })
			.findLast(entry => entry.id);
		t.check(previous?.id, "取得原会话末端记录，以构造旧版自定义日志", previous);
		const legacy = `${base}${base.endsWith("\n") ? "" : "\n"}${[
			{
				type: "custom",
				customType: "task-goal",
				id: "fa4512be",
				parentId: previous.id,
				timestamp: "2024-01-01T00:00:00.000Z",
				data: { kind: "set", objective: legacyText },
			},
			{
				type: "custom",
				customType: "task-goal",
				id: "fa4512bf",
				parentId: "fa4512be",
				timestamp: "2024-01-01T00:00:01.000Z",
				data: { kind: "state", version: "fa4512be", phase: "pending" },
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`;
		await Bun.write(journal.file, legacy);
		const resumed = await model.open(["--session", journal.file]);
		const view = await resumed.wait("Legacy assistant response LG-232.");
		t.check(
			view.includes(legacyText) && !/目标执行中|监督验收中|待验收|目标已暂停|目标已完成/.test(view),
			"展示旧普通消息但不恢复旧目标或阶段",
			view,
		);
		t.equal(model.calls.length, 1);
		await resumed.close();
		const reopened = await journal.read();
		t.check(
			reopened.startsWith(legacy),
			"已有普通记录与旧目标记录的字节保持不变",
			reopened
				.split("\n")
				.slice(-8)
				.map(line => line.slice(0, 160)),
		);
		t.check(
			!reopened.slice(legacy.length).includes('"customType":"task-goal"'),
			"没有迁移或补写目标记录",
			reopened.slice(legacy.length),
		);
	}),
	test("宽窄终端切换保留高优先级模型段，目标正文不进入状态栏", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		const objective = "STATUS-OBJECTIVE-381: " + "Check one more requirement. ".repeat(12).trimEnd();
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, "STATUS-OBJECTIVE-381"), "Long goal output complete.");
		const checking = await model.call(1, REVIEWER, "STATUS-OBJECTIVE-381");
		const wide = await ui.wait("监督验收中");
		const bar = wide.split("\n").find(row => row.includes(PRIMARY));
		t.check(
			bar?.includes("监督验收中") && !bar.includes("STATUS-OBJECTIVE-381"),
			"监督短状态与模型同一行，正文只显示在聊天区",
			bar,
		);
		await ui.resize(26, 44);
		// A resize can temporarily wrap the old wide frame. Wait for the new complete model bar.
		await ui.wait(/╭[^\n]*goal-primary[^\n]*╮/);
		const narrow = await ui.wait(PRIMARY);
		t.equal(narrow.split("\n").filter(row => row.includes(PRIMARY)).length, 1);
		t.check(
			!narrow
				.split("\n")
				.find(row => row.includes(PRIMARY))
				?.includes("STATUS-OBJECTIVE"),
			"缩窄后正文仍未侵入状态栏",
			narrow,
		);
		t.check(
			!narrow.includes("监督验收中") ||
				narrow.split("\n").some(row => row.includes(PRIMARY) && row.includes("监督验收中")),
			"窄终端允许裁剪阶段，但不得使其占新行",
			narrow,
		);
		await ui.resize(124, 44);
		await ui.wait("监督验收中");
		verdict(checking, "pass");
		await ui.wait("目标已完成");
	}),
];
