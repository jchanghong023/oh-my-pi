import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, openEditor, submit } from "./fixture";

export default [
	{ failure: false, label: "子代理会话直接显示共享派工和独立任务，正常提交的结果只显示一次" },
	{ failure: true, label: "子代理提交部分结果后遇到真实请求错误，保留部分结果及失败提示" },
].map(({ failure, label }) =>
	test(label, async (t: Context) => {
		const shared = "Shared directive: retain the file evidence.";
		const task = "Individual assignment: report the assigned evidence.";
		const outcome = "Subagent submitted the acceptance evidence.";
		const error = "Acceptance provider rejected the continuation";
		const main = "Parent dispatched the acceptance worker.";
		const worker = "acceptance-worker";
		const initial = "Dispatch one acceptance worker now.";
		let childRequest = false;
		let partialResult = "";
		const agent = await localModel(t, request => {
			const texts = request.messages.map(message => JSON.stringify(message.content) ?? "");
			if (texts.some(text => text.includes(task))) {
				childRequest ||= texts.some(text => text.includes(shared));
				const report = request.messages.find(message => message.role === "tool");
				if (report) {
					if (failure) {
						partialResult = JSON.stringify(report.content) ?? "";
						t.capture("incremental yield acknowledgement", partialResult);
					}
					return failure
						? Response.json({ error: { message: error, type: "invalid_request_error" } }, { status: 400 })
						: { content: "" };
				}
				return invokeTool(
					"acceptance-yield",
					"yield",
					failure ? { type: ["explanation"], data: outcome } : { data: { result: outcome } },
				);
			}
			const toolMessages = request.messages.filter(message => message.role === "tool");
			if (toolMessages.length) {
				t.capture("dispatch result", JSON.stringify(toolMessages));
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
						agent: failure ? "reviewer" : "task",
						task,
						solutionSpace: "Report the evidence without changing files.",
						...(failure
							? {}
							: {
									outputSchema: {
										type: "object",
										properties: { result: { type: "string" } },
										required: ["result"],
									},
								}),
					},
				],
			});
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, plan: model },
				task: { structured: true, prewalk: false },
				retry: { enabled: false },
			}),
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, initial);
		await ui.wait(main);
		await t.wait(() => childRequest, "实际派工请求包含共享要求和独立任务", 10_000);
		await submit(ui, "/hub");
		await ui.wait(new RegExp(`${worker} ${failure ? "failed" : "completed"}`));
		await ui.keys("1");
		await ui.wait("2:activity");
		await ui.wait(worker);
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Agent Hub"), "打开已完成子代理的会话");
		const result = await ui.wait(failure ? error : outcome);
		t.check(
			result.includes(shared) && result.includes(task) && result.indexOf(shared) < result.indexOf(task),
			"子代理画面按顺序呈现完整派工要求和任务",
			result,
		);
		// Compact's separate activity panel can summarize the yield arguments.
		// Count submitted answers in the transcript, not tool-argument echoes.
		const transcript = result.split(/^[^\n]*F4 工具记录[^\n]*$/m)[0] ?? result;
		if (failure) {
			const failed = await ui.wait(error);
			t.check(
				partialResult.includes("Result submitted."),
				"API 报错前至少有一项结构化部分结果已被接受",
				partialResult,
			);
			t.check(
				failed.includes(error) && !/Submit Result 2 fields|Operation aborted/.test(failed),
				"部分提交后真实请求错误仍可见，未显示成功收尾",
				failed,
			);
		} else {
			t.equal(transcript.split(outcome).length - 1, 1);
			t.check(!result.includes("Operation aborted"), "正常提交、自动收尾不误报中断", result);
		}
	}),
);
