import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	AUTHORIZATION,
	goalFixture,
	messageText,
	PRIMARY,
	REVIEWER,
	say,
	submit,
	toolCall,
	tools,
	UNATTENDED,
	users,
	verdict,
} from "../session-task-goal/fixture";

const EMPTY = "Goal queue is empty.";
const CHECKING = "监督验收中";
const A = "Deliver the local queue example A-250.";
const B = "Write the example for queue head B-251.";
const C = "Document the final case C-252.";

export default [
	test("等待项多行与重复各占一项，管理词可作正文，清队只移除未交付项", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/goal-queue Refuse this before a goal Q-253.");
		await ui.wait("Start a goal before adding to the goal queue.");
		await submit(ui, "/goal-queue retry");
		await ui.wait("No failed goal to retry.");
		t.equal(model.calls.length, 0);
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, `/task-goal set ${A}`);
		const main = await model.call(0, PRIMARY, A);
		main.write({ content: "Streaming goal A's report." });
		await ui.wait("Streaming goal A's report.");
		const multiline = "clear stale caches\nAcceptance: preserve old reproducible builds Q-254.";
		await submit(ui, `/goal-queue\n${multiline}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, `/goal-queue ${C}`);
		await ui.wait("Queued goal #2.");
		await submit(ui, `/goal-queue ${multiline}`);
		await ui.wait("Queued goal #3.");
		await submit(ui, "/goal-queue");
		const listing = await ui.wait(
			/1\. clear stale caches\r?\n[^\n]*Acceptance: preserve old reproducible builds Q-254\.[\s\S]*2\. Document the final case C-252\.[\s\S]*3\. clear stale caches\r?\n[^\n]*Acceptance: preserve old reproducible builds Q-254\./,
		);
		t.check(!listing.includes(`1. ${A}`), "队列不包含当前目标", listing);
		t.equal(model.calls.length, 1);
		say(main, " Final goal A report for checking.");
		const review = await model.call(1, REVIEWER, A);
		await ui.wait(CHECKING);
		t.check(
			!review.requestText.includes("Q-254") && !review.requestText.includes(C),
			"等待项不成为 A 的验收条件",
			review.requestText,
		);
		await submit(ui, "/goal-queue clear");
		await ui.wait("Goal queue cleared.");
		await submit(ui, "/goal-queue");
		await ui.wait(EMPTY);
		verdict(review, "pass");
		await ui.wait("目标已完成");
		const before = (await ui.screen()).split("Start a goal before adding to the goal queue.").length;
		await submit(ui, "/goal-queue Refuse this after completion Q-255.");
		await t.wait(
			async () => (await ui.screen()).split("Start a goal before adding to the goal queue.").length > before,
			"完成目标也不能接收新等待项",
		);
		t.equal(model.calls.length, 2);
		const journal = await model.journal();
		const log = await journal.read();
		for (const hidden of ["Q-253", "Q-254", "Q-255", C])
			t.check(!log.includes(hidden), `等待或未接受正文不写日志：${hidden}`, log);
	}),
	test(
		"监督目标在暂停、待验收、授权和缺项续办时不接力，首次通过按序只交付一项",
		async (t: Context) => {
			const model = await goalFixture(t);
			const ui = await model.open();
			await submit(ui, "/vibe");
			await ui.wait("Vibe mode enabled.");
			await submit(ui, `/task-goal set ${A}`);
			say(await model.call(0, PRIMARY, A), "The first report needs further work.");
			const paused = await model.call(1, REVIEWER, A);
			await ui.wait(CHECKING);
			const next = `${B}\nAcceptance: use the exact quoted format.`;
			await submit(ui, `/goal-queue ${next}`);
			await ui.wait("Queued goal #1.");
			await submit(ui, `/goal-queue ${C}`);
			await ui.wait("Queued goal #2.");
			await ui.keys("escape");
			await ui.wait("目标已暂停");
			verdict(paused, "pass");
			await submit(ui, "/goal-queue");
			await ui.wait(/1\. Write the example for queue head B-251\.[\s\S]*2\. Document the final case C-252\./);
			t.equal(model.calls.length, 2);
			await submit(ui, "Manually resume goal A.");
			say(await model.call(2, PRIMARY, "Manually resume goal A."), "I need explicit confirmation to continue A.");
			verdict(await model.call(3, REVIEWER, A), "authorization");
			const authorized = await model.call(4, PRIMARY, AUTHORIZATION);
			t.equal(users(authorized).at(-1), AUTHORIZATION);
			say(authorized, "A still needs an example.");
			const inconclusive = await model.call(5, REVIEWER, "A still needs an example.");
			verdict(inconclusive, "pending");
			await ui.wait("待验收");
			await submit(ui, "Recheck goal A without advancing the queue.");
			say(await model.call(6, PRIMARY, "Recheck goal A"), "Goal A is missing a minimal worked example.");
			verdict(await model.call(7, REVIEWER, A), "continue", "Add A's minimal worked example.");
			const missing = await model.call(8, PRIMARY, "Add A's minimal worked example.");
			t.check(users(missing).at(-1)?.includes(UNATTENDED), "缺项仍是 A 的用户续办而不是移交", users(missing));
			say(missing, "Goal A delivered with a minimal example.");
			const pass = await model.call(9, REVIEWER, "Goal A delivered with a minimal example.");
			for (const call of model.calls) {
				t.check(
					!call.requestText.includes(B) && !call.requestText.includes(C),
					"A 的所有模型请求均不包含未交付的等待项",
					call.requestText,
				);
			}
			verdict(pass, "pass");
			const b = await model.call(10, PRIMARY, B);
			t.equal(users(b).at(-1), next);
			await submit(ui, "/goal-queue");
			await ui.wait(`1. ${C}`);
			say(b, "B requires one more round.");
			const bReview = await model.call(11, REVIEWER, "B requires one more round.");
			t.check(
				bReview.requestText.includes(next) && !bReview.requestText.includes(A),
				"B 根据自己的验收条件独立验收",
				bReview.requestText,
			);
			verdict(bReview, "continue", "Complete the B formatting check.");
			say(await model.call(12, PRIMARY, "Complete the B formatting check."), "B's formatting has been checked.");
			const bPass = await model.call(13, REVIEWER, "B's formatting has been checked.");
			t.check(!bPass.requestText.includes(C), "C 等待到 B 通过而不是中途接力", bPass.requestText);
			verdict(bPass, "pass");
			const c = await model.call(14, PRIMARY, C);
			t.equal(users(c).at(-1), C);
			say(c, "Final C documentation has been delivered.");
			verdict(await model.call(15, REVIEWER, "Final C documentation has been delivered."), "pass");
			await ui.wait("目标已完成");
			await submit(ui, "/goal-queue");
			await ui.wait(EMPTY);
			t.equal(model.calls.length, 16);
		},
		{ timeoutMs: 45_000 },
	),
	...([false, true] as const).map(autopilot =>
		test(
			autopilot ? "无人值守目标结算后接力，保留工具限制和提示" : "普通目标结算后等用户输入结束再按序接力",
			async (t: Context) => {
				const model = await goalFixture(t, { goal: { continuationModes: [] } });
				const ui = await model.open();
				await submit(ui, `/${autopilot ? "goal-autopilot" : "goal"} ${A}`);
				const first = await model.call(0, PRIMARY, A);
				t.check(tools(first).includes("goal"), "真实目标工具已启用", tools(first));
				await submit(ui, `/goal-queue ${B}`);
				await ui.wait("Queued goal #1.");
				await submit(ui, `/goal-queue ${C}`);
				await ui.wait("Queued goal #2.");
				let next = 1;
				async function complete(request: typeof first, id: string) {
					if (autopilot) {
						toolCall(request, "goal", { op: "complete" }, `call_goal_review_${id}`);
						request = await model.call(next++, PRIMARY, "Status: active");
						const review = request.body.messages.findLast(message => message.role === "tool");
						t.check(
							review && messageText(review).includes("Status: active") && !tools(request).includes("ask"),
							`${id} 首次申请后仍在自查`,
							review,
						);
						if (id === "a") t.check(!request.requestText.includes(B), "自查阶段不交付 B", users(request));
					}
					toolCall(request, "goal", { op: "complete" }, `call_goal_complete_${id}`);
					const finish = await model.call(next++, PRIMARY, "Status: complete");
					const result = finish.body.messages.findLast(message => message.role === "tool");
					t.check(result && messageText(result).includes("Status: complete"), `${id} 已完成`, result);
					return finish;
				}
				const finishA = await complete(first, "a");
				finishA.write({ content: "Finishing A's public reply." });
				await ui.wait("Finishing A's public reply.");
				await submit(ui, "/goal-queue");
				await ui.wait(`2. ${C}`);
				const draft = "User note stays ahead of the automatic queue.";
				await ui.paste(draft);
				await ui.wait(draft);
				t.equal(model.calls.length, next);
				t.check(
					!finishA.requestText.includes(B) && !finishA.requestText.includes(C),
					"完成工具调用后的最终回复期间仍隔离 B、C",
					finishA.requestText,
				);
				say(finishA, " A is done.");
				await ui.wait("A is done.");
				const journal = await model.journal();
				await t.wait(
					async () => (await journal.read()).includes('"customType":"goal-completed"'),
					"A 的完成和收尾已记入会话",
				);
				const screen = await ui.screen();
				t.check(screen.includes(draft), "完成 A 后不覆盖未提交草稿", screen);
				t.equal(model.calls.length, next);
				await ui.keys("enter");
				const note = await model.call(next++, PRIMARY, draft);
				t.equal(users(note).at(-1), draft);
				t.check(!tools(note).includes("goal"), "A 收尾完成后用户输入仍是普通消息", tools(note));
				say(note, "User note processed before any handoff.");
				const b = await model.call(next++, PRIMARY, B);
				t.equal(users(b).at(-1), B);
				t.check(tools(b).includes("goal"), "B 按上游目标模式启动，不降级为普通消息", tools(b));
				t.equal(tools(b).includes("ask"), !autopilot && tools(note).includes("ask"));
				t.equal(b.requestText.includes(UNATTENDED), autopilot);
				say(await complete(b, "b"), "B is done.");
				const c = await model.call(next++, PRIMARY, C);
				t.equal(users(c).at(-1), C);
				say(await complete(c, "c"), "C is done.");
				await ui.wait("C is done.");
				await submit(ui, "/goal-queue");
				await ui.wait(EMPTY);
				t.equal(model.calls.length, autopilot ? 10 : 7);
			},
		),
	),
	...([false, true] as const).map(restart =>
		test(
			restart
				? "启动失败队首及失败状态不会从重启后的会话恢复"
				: "首项启动失败后保留队首，恢复启动条件也只在手动重试后交付一次",
			async (t: Context) => {
				const options = { continuationModes: [] };
				const model = await goalFixture(t, { goal: options });
				const release = Promise.withResolvers<void>();
				let preparing = false;
				const gate = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					async fetch() {
						preparing = true;
						await release.promise;
						return new Response("Admit the queued objective.");
					},
				});
				t.defer(() => gate.stop(true));
				const extension = path.join(t.cwd, "queue-start-gate.ts");
				await Bun.write(
					extension,
					`export default function (pi) {
	pi.on("before_agent_start", async (event) => {
		if (event.prompt === ${JSON.stringify(B)}) {
			await fetch(${JSON.stringify(gate.url.origin)});
		}
	});
}`,
				);
				const ui = await model.open(["--trusted-extension", extension]);
				await submit(ui, `/goal ${A}`);
				const a = await model.call(0, PRIMARY, A);
				t.check(tools(a).includes("goal"), "A 按目标模式启动", tools(a));
				await submit(ui, `/goal-queue ${B}`);
				await ui.wait("Queued goal #1.");
				await submit(ui, `/goal-queue ${C}`);
				await ui.wait("Queued goal #2.");
				toolCall(a, "goal", { op: "complete" }, "call_complete_before_failure");
				const final = await model.call(1, PRIMARY, "Status: complete");
				// The public config watcher applies this change while A is in its final response.
				await model.configure({ goal: { ...options, enabled: false } });
				await t.wait(
					async () => {
						if ((await ui.screen()).includes("Goal mode is disabled. Enable it in settings")) return true;
						await submit(ui, "/goal show");
						return false;
					},
					"运行中的 CLI 已加载 goal.enabled=false",
					4_000,
				);
				say(final, "A completed with new goal startup disabled.");
				await ui.wait("Goal start failed: Goal mode is disabled.");
				await submit(ui, "/goal-queue");
				await ui.wait(
					/Goal start failed\. Use \/goal-queue retry\.[\s\S]*Reason: Goal mode is disabled\.[\s\S]*1\. Write the example for queue head B-251\.[\s\S]*2\. Document the final case C-252\./,
				);
				t.equal(model.calls.length, 2);
				if (restart) {
					const journal = await model.journal();
					await ui.close();
					const reopened = await model.open(["--session", journal.file]);
					await reopened.wait("A completed with new goal startup disabled.");
					await submit(reopened, "/goal-queue");
					await reopened.wait(EMPTY);
					await submit(reopened, "/goal-queue retry");
					await reopened.wait("No failed goal to retry.");
					const log = await journal.read();
					t.check(!log.includes(B) && !log.includes(C), "失败队首与后续等待项不写入会话日志", log);
					t.equal(model.calls.length, 2);
					return;
				}
				await submit(ui, "/goal-queue retry");
				const failure = "Goal start failed: Goal mode is disabled.";
				await t.wait(
					async () => (await ui.screen()).split(failure).length >= 3,
					"条件仍不满足时重复失败，原队首保留",
				);
				await model.configure();
				await t.wait(
					async () => {
						if ((await ui.screen()).includes("No goal set.")) return true;
						await submit(ui, "/goal show");
						return false;
					},
					"运行中的 CLI 已恢复新目标启动条件",
					4_000,
				);
				await submit(ui, "Check that regaining idle does not retry the failed head.");
				const ordinary = await model.call(2, PRIMARY, "Check that regaining idle");
				t.check(
					!ordinary.requestText.includes(B) && !ordinary.requestText.includes(C),
					"恢复启动条件且继续对话不会自动跳过或重试失败项",
					ordinary.requestText,
				);
				say(ordinary, "Idle again after the ordinary message.");
				await ui.wait("Idle again after the ordinary message.");
				await submit(ui, "/goal-queue retry");
				try {
					await t.wait(() => preparing, "队首 B 已进入首次交付但模型请求尚未发出");
					await submit(ui, "/goal-queue retry");
					await ui.wait("No failed goal to retry.");
					t.equal(model.calls.length, 3);
				} finally {
					release.resolve();
				}
				const b = await model.call(3, PRIMARY, B);
				t.equal(users(b).at(-1), B);
				await submit(ui, "/goal-queue");
				await ui.wait(`1. ${C}`);
				t.equal(model.calls.length, 4);
			},
		),
	),
	test("队首已交付后模型运行报错，不恢复成可重试的启动失败项", async (t: Context) => {
		const model = await goalFixture(t, { goal: { continuationModes: [] } });
		const ui = await model.open();
		await submit(ui, `/goal ${A}`);
		const a = await model.call(0, PRIMARY, A);
		await submit(ui, `/goal-queue ${B}`);
		await ui.wait("Queued goal #1.");
		await submit(ui, `/goal-queue ${C}`);
		await ui.wait("Queued goal #2.");
		toolCall(a, "goal", { op: "complete" }, "call_complete_before_runtime_error");
		say(await model.call(1, PRIMARY, "Status: complete"), "A finished before B's runtime error.");
		const b = await model.call(2, PRIMARY, B);
		t.equal(users(b).at(-1), B);
		b.write({ content: "B has already started its model turn QERR-180." });
		await ui.wait("B has already started its model turn QERR-180.");
		b.fail();
		const journal = await model.journal();
		await t.wait(
			async () => (await journal.read()).includes('"stopReason":"error"'),
			"已交付的 B 运行期间出现并持久化模型错误",
			8_000,
		);
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${C}`);
		await submit(ui, "/goal-queue retry");
		const noRetry = await ui.wait("No failed goal to retry.");
		t.check(!noRetry.includes("Goal start failed"), "运行错误不混入启动失败状态", noRetry);
		t.equal(model.calls.length, 3);
	}),
	...(["clear", "replace", "exit", "restart"] as const).map(action =>
		test(`旧监督批次失效：${{ clear: "清除", replace: "替换", exit: "退出 Team", restart: "重启会话" }[action]}后不接力`, async (t: Context) => {
			const model = await goalFixture(t);
			const ui = await model.open();
			await submit(ui, "/team");
			await ui.wait("Vibe mode enabled.");
			await submit(ui, "/task-goal set Keep A alive until a session boundary.");
			say(await model.call(0, PRIMARY, "Keep A alive"), "A's ordinary assistant transcript is retained.");
			const held = await model.call(1, REVIEWER, "Keep A alive");
			await ui.wait(CHECKING);
			await submit(ui, `/goal-queue ${B}`);
			await ui.wait("Queued goal #1.");
			await submit(ui, `/goal-queue ${C}`);
			await ui.wait("Queued goal #2.");
			const journal = await model.journal();
			let active = ui;
			if (action === "restart") {
				await ui.close();
				active = await model.open(["--session", journal.file]);
				await active.wait("A's ordinary assistant transcript is retained.");
			} else if (action === "replace") {
				await submit(ui, "/task-goal set Replacement queue batch objective.");
				say(await model.call(2, PRIMARY, "Replacement queue batch objective."), "Replacement goal finished.");
				verdict(held, "pass");
				verdict(await model.call(3, REVIEWER, "Replacement goal finished."), "pass");
				await ui.wait("目标已完成");
			} else {
				await submit(ui, action === "clear" ? "/task-goal clear" : "/team");
				await ui.wait(action === "clear" ? "Task goal cleared." : "/team mode disabled.");
			}
			verdict(held, "pass");
			await submit(active, "/goal-queue");
			await active.wait(EMPTY);
			const probe = "Ordinary message after invalidating the old queue.";
			await submit(active, probe);
			say(await model.call(action === "replace" ? 4 : 2, PRIMARY, probe), "No queued objective took over.");
			await active.wait("No queued objective took over.");
			t.equal(model.calls.length, action === "replace" ? 5 : 3);
			const log = await journal.read();
			t.check(!log.includes(B) && !log.includes(C), "未交付的队列不进入日志或恢复后的模型", log);
		}),
	),
];
