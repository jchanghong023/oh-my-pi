import * as path from "node:path";
import { saveTaskModelConfig } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, openEditor, submit } from "./fixture";

export default [
	test("子代理会话直接显示共享派工和独立任务，正常提交的结果只显示一次", async (t: Context) => {
		const shared = "Shared directive: retain the file evidence.";
		const task = "Individual assignment: report the assigned evidence.";
		const outcome = "Subagent submitted the acceptance evidence.";
		const main = "The documentation review has been assigned.";
		const worker = "acceptance-worker";
		const initial = "Delegate the documentation review.";
		const agent = await localModel(t, request => {
			const texts = request.messages.map(message => JSON.stringify(message.content) ?? "");
			if (texts.some(text => text.includes(task))) {
				if (request.messages.some(message => message.role === "tool")) return { content: "" };
				return invokeTool("acceptance-yield", "yield", { data: { result: outcome } });
			}
			const toolMessages = request.messages.filter(message => message.role === "tool");
			if (toolMessages.length) {
				return { content: main };
			}
			if (
				!request.messages.some(
					message => message.role === "user" && (JSON.stringify(message.content)?.includes(initial) ?? false),
				)
			) {
				return { content: "Acceptance background request." };
			}
			return invokeTool("acceptance-task", "task", {
				intent: "Dispatching one acceptance task",
				context: shared,
				tasks: [
					{
						name: worker,
						agent: "task",
						task,
						solutionSpace: "Report the evidence without changing files.",
						outputSchema: {
							type: "object",
							properties: { result: { type: "string" } },
							required: ["result"],
						},
					},
				],
			});
		});
		await saveTaskModelConfig(agent, { retry: { enabled: false } });
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, initial);
		await ui.wait(main);
		await submit(ui, "/hub");
		await ui.wait(`${worker} completed`);
		await ui.keys("1");
		await ui.wait("2:activity");
		await ui.wait(worker);
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Agent Hub"), "打开已完成子代理的会话");
		const result = await ui.wait(outcome);
		// Compact's separate activity panel can summarize the yield arguments.
		// Count submitted answers in the transcript, not tool-argument echoes.
		const transcript = result.split(/^[^\n]*F4 工具记录[^\n]*$/m)[0] ?? result;
		t.check(
			transcript.includes(shared) && transcript.indexOf(shared) < transcript.indexOf(task),
			"子代理画面按顺序呈现完整派工要求和任务",
			result,
		);
		t.equal(transcript.split(outcome).length - 1, 1);
		t.check(!result.includes("Operation aborted"), "正常提交、自动收尾不误报中断", result);
	}),
];
