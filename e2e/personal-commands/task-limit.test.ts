import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { heldReply, invokeTool, localModel, modelText, openEditor, submit } from "../terminal-interaction/fixture";

export default [
	test("提高当前会话的并发上限会唤醒排队派工，不中断已运行任务", async (t: Context) => {
		const stopped: string[] = [];
		const initial = "Run two isolated concurrency fixture tasks.";
		const ready = "Both fixture tasks were submitted.";
		const tasks = ["First concurrency fixture task.", "Second concurrency fixture task."];
		const calls: string[] = [];
		const agent = await localModel(t, ({ model, messages }) => {
			const text = messages.map(message => modelText(message.content)).join("\n");
			if (text.includes("Label the delegated work in the next user message"))
				return { content: "<title>Fixture Worker</title>" };
			if (text.includes("Ephemeral side-channel turn; reuses current conversation context."))
				return { content: "Fixture housekeeping." };
			const task = tasks.find(item =>
				messages.some(message => message.role === "user" && modelText(message.content).includes(item)),
			);
			if (task) {
				calls.push(task);
				return heldReply(model, `Streaming ${task}`, () => {
					stopped.push(task);
				});
			}
			if (messages.some(message => message.role === "tool")) return { content: ready };
			if (!text.includes(initial)) return { content: "Background fixture request." };
			return invokeTool("dispatch-two", "task", {
				intent: "Queueing two independent fixture workers",
				context: "Concurrency fixture; do not change files.",
				tasks: tasks.map((task, index) => ({
					agent: "task",
					name: `limit-fixture-${index + 1}`,
					task,
					solutionSpace: "Read-only report.",
				})),
			});
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, plan: model },
				task: { prewalk: false, structured: false },
			}),
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/maxconcurrency 1");
		await ui.wait("Max concurrent tasks: 1");
		await submit(ui, initial);
		await ui.wait(ready);
		await t.wait(() => calls.length > 0, "上限为 1 时首个子代理发出模型请求");
		await ui.wait(/Subagents · 1 running/, 5_000);
		const queued = await ui.wait("#limit-fixture-2", 5_000);
		t.check(
			queued.includes("#limit-fixture-1") && calls.length === 1,
			"两个任务已登记，但上限为 1 时只有一个子代理发起请求",
			{ queued, calls },
		);
		await submit(ui, "/maxconcurrency 2");
		await ui.wait("Max concurrent tasks: 2");
		await t.wait(() => calls.length === 2, "不释放第一个工作者的情况下第二个工作者已发起请求");
		t.equal(stopped, []);
		t.equal([...calls].sort(), tasks);
	}),
];
