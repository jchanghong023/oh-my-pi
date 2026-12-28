import { type Context, test } from "../helpers/suite";
import { goalFixture, messageText, PRIMARY, REVIEWER, say, submit, toolCall, tools } from "./fixture";

export default [
	test("监督角色未配置可用模型且禁用备用时，主代理成功后待验收且不自动续办", async (t: Context) => {
		const model = await goalFixture(t, {
			modelRoles: { smol: "goal-e2e/nonexistent-reviewer" },
			retry: { enabled: false, fallbackChains: { smol: [] } },
		});
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Deliver without an available independent review model MISSING-ROLE-710.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, objective), "Primary work completed; nothing has independently confirmed it.");
		const pending = await ui.wait("待验收");
		t.check(!pending.includes("目标已完成"), "不能用主代理自报完成代替缺失的监督", pending);
		t.equal(model.calls.length, 1);
		await submit(ui, "/task-goal clear");
		await ui.wait("Task goal cleared.");
		await submit(ui, "Check that the ordinary primary model still works after clear.");
		say(
			await model.call(1, PRIMARY, "Check that the ordinary primary model still works"),
			"Ordinary reply after unavailable-role check.",
		);
		const after = await ui.wait("Ordinary reply after unavailable-role check.");
		t.check(!/待验收|监督验收中|目标已完成/.test(after), "清除后恢复普通会话，不排队补做旧验收", after);
		t.equal(model.calls.length, 2);
	}),
	...([false, true] as const).map(goal =>
		test(
			goal
				? "进行中目标不接管无界面工作者主动发出的 ask 调用"
				: "没有目标时无界面工作者的真实 ask 调用仍按原规则拒绝",
			async (t: Context) => {
				const model = await goalFixture(t);
				const ui = await model.open();
				await submit(ui, "/team");
				await ui.wait("Vibe mode enabled.");
				const objective = "Use the worker to check harmless local preference handling WK-ASK-610.";
				await submit(ui, goal ? `/task-goal set ${objective}` : objective);
				const director = await model.call(0, PRIMARY, objective);
				if (goal) await ui.wait("目标执行中");
				const assignment = "Check whether this worker can display a local preference form WK-ASK-611.";
				toolCall(
					director,
					"vibe_spawn",
					{ cli: "fast", name: "ask-boundary", prompt: assignment },
					"call_worker_ask_boundary",
				);
				await t.wait(
					() => model.calls.some(call => call.body.model === REVIEWER && call.requestText.includes(assignment)),
					"真实 Team 工作者收到独立任务",
				);
				const worker = model.calls.find(
					call => call.body.model === REVIEWER && call.requestText.includes(assignment),
				)!;
				// The real Team worker has no interactive permission UI; it must not borrow the main session's.
				t.check(!tools(worker).includes("ask"), "无界面工作者不声明主会话的 ask", tools(worker));
				const question = "Which fixture color do you prefer WK-ASK-612?";
				toolCall(
					worker,
					"ask",
					{ html: `<label>${question}<input name="color"></label>` },
					"call_actual_worker_ask",
				);
				const isRejected = (call: typeof worker) =>
					call.body.model === REVIEWER &&
					call.body.messages.some(
						message => message.role === "tool" && messageText(message).includes("Tool ask not found"),
					);
				await t.wait(
					() => model.calls.some(isRejected),
					"真实工作者收到 ask 不可用的工具结果，而不是超时或任意回答",
				);
				const result = model.calls.find(isRejected)!;
				t.check(
					!result.requestText.includes(objective),
					"工作者工具回合不借用主会话目标或固定授权",
					result.requestText,
				);
				const screen = await ui.screen();
				t.check(!screen.includes(question), "无界面工作者的 ask 没有弹到主会话", screen);
				say(result, "Worker observed the genuine unavailable ask result.");
			},
		),
	),
];
