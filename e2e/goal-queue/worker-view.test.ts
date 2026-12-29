import { type Context, test } from "../helpers/suite";
import { goalFixture, PRIMARY, REVIEWER, say, submit, toolCall, tools, verdict } from "../session-task-goal/fixture";

export default [
	test("浏览 Team 工作者或取消退出不清队，主会话目标不发给工作者", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		const objective = "Keep the director's task while viewing the worker WK-501.";
		await submit(ui, `/task-goal set ${objective}`);
		const director = await model.call(0, PRIMARY, objective);
		t.check(!tools(director).includes("ask"), "主会话进行中移除 ask", tools(director));
		const waiting = "Keep this queued solely for the director WK-502.";
		await submit(ui, `/goal-queue ${waiting}`);
		await ui.wait("Queued goal #1.");
		const assignment = "Report worker-local evidence WK-503.";
		toolCall(director, "vibe_spawn", { cli: "fast", name: "queue-worker", prompt: assignment }, "call_queue_worker");
		await t.wait(
			() => model.calls.some(call => call.body.model === REVIEWER && call.requestText.includes(assignment)),
			"真实 Team 工作者向模拟模型派发首轮请求",
		);
		const worker = model.calls.find(call => call.body.model === REVIEWER && call.requestText.includes(assignment))!;
		t.check(
			!worker.requestText.includes(objective) && !worker.requestText.includes(waiting),
			"工作者不继承主会话目标和队列",
			worker.requestText,
		);
		worker.write({ content: "Worker-local visible progress WK-504." });
		await ui.keys("ctrl+s");
		await ui.wait("Agent Hub");
		await ui.wait("queue-worker");
		await ui.keys("down");
		await ui.keys("enter");
		await ui.wait("Worker-local visible progress WK-504.");
		await submit(ui, "/goal-queue Reject this worker-local queue input WK-505.");
		await ui.wait("/goal-queue requires the main session.");
		await submit(ui, "/task-goal set Reject the worker-local target WK-506.");
		await ui.wait("That command runs in the main session");
		await ui.keys("ctrl+u");
		await ui.keys("escape");
		await ui.wait("目标执行中");
		await submit(ui, "/goal-queue");
		await ui.wait(`1. ${waiting}`);
		await submit(ui, "/team");
		await ui.wait("Exit /team?");
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Exit /team?"), "取消退出对话框已关闭");
		const stillRunning = await ui.wait("目标执行中");
		t.check(!stillRunning.includes("/team mode disabled."), "取消退出保留 Team 主会话目标", stillRunning);
		t.check(
			model.calls.every(call => !/WK-505|WK-506/.test(call.requestText)),
			"拒绝的工作者命令没有路由到任一模型",
			model.calls.length,
		);

		await t.wait(() => model.calls.length >= 3, "派工后的主会话继续执行");
		const follow = model.calls.find(
			call => call !== worker && call !== director && tools(call).includes("vibe_spawn"),
		);
		t.check(follow, "派工后主会话仍拥有派工工具", model.calls.length);
		// The post-spawn request predates the worker's result. Consume its handover before reporting completion.
		const resultIndex = model.calls.length;
		toolCall(follow, "vibe_wait", { sessions: ["queue-worker"], timeout: 6 }, "call_wait_queue_worker");
		say(worker, " Completed handover WK-507.");
		const result = await model.call(resultIndex, PRIMARY, "Completed handover WK-507.");
		t.check(!result.requestText.includes(waiting), "接收工作者交付时未提前启动下一项目标", result.requestText);
		say(result, "Final report WK-508.");
		await ui.wait("监督验收中");
		await t.wait(
			() => model.calls.some(call => call.body.model === REVIEWER && call.requestText.includes(objective)),
			"监督请求已到达",
		);
		const review = model.calls.find(call => call.body.model === REVIEWER && call.requestText.includes(objective));
		t.check(review, "主会话正在等待验收", model.calls.length);
		await ui.keys("ctrl+s");
		await ui.wait("Agent Hub");
		await ui.keys("down");
		await ui.keys("enter");
		await ui.wait("Completed handover WK-507.");
		const next = model.calls.length;
		verdict(review, "pass");
		const handoff = await model.call(next, PRIMARY, waiting);
		t.check(tools(handoff).includes("vibe_spawn"), "查看空闲工作者时主会话接力", tools(handoff));
		await ui.wait("Completed handover WK-507.");
	}),
];
