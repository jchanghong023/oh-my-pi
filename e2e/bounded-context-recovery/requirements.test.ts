import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { answer, configure, provider, refusal, startup } from "./fixture";

export default [
	test("受保护目录拒绝写入，模型正常处理工具拒绝而不进入持续重试", async (t: Context) => {
		const relative = "protected/unchanged.txt";
		const original = "ORIGINAL-USER-DATA\n";
		await Bun.write(path.join(t.cwd, relative), original);
		let toolRefusal = "";
		const remote = provider(t, {
			http(request, index) {
				if (index === 1) {
					return sse(
						toolEvents(
							"write",
							JSON.stringify({ path: relative, content: "MUST-NOT-OVERWRITE" }),
							"resp_denied_write",
							"call_denied_write",
						),
					);
				}
				const input = request.body.input as { type?: string; call_id?: string; output?: string }[];
				const output = input.find(
					item => item.type === "function_call_output" && item.call_id === "call_denied_write",
				);
				toolRefusal = String(output?.output ?? "");
				return answer(
					toolRefusal.includes("Requirements mode: only creating or updating")
						? "PROTECTED-PATH-REJECTION-HANDLED"
						: "TOOL-DID-NOT-ENFORCE-PATH-BOUNDARY",
					index,
				);
			},
		});
		await configure(t, remote.url, { composer: { predictions: false } });
		const ui = await terminal(t, [...startup, "--max-context", "30k"], { cols: 135, rows: 38 });
		await ui.wait(/e2e-main/i);
		await ui.type("/requirements Try the isolated protected-path write and report the result.");
		await ui.keys("enter");
		const screen = await ui.wait(/PROTECTED-PATH-REJECTION-HANDLED|TOOL-DID-NOT-ENFORCE-PATH-BOUNDARY/);
		t.check(
			screen.includes("PROTECTED-PATH-REJECTION-HANDLED"),
			"工具报告需求模式写入目录限制且正常完成本轮",
			toolRefusal,
		);
		t.equal(await Bun.file(path.join(t.cwd, relative)).text(), original);
		t.equal(remote.requests.length, 2);
	}),
	test(
		"退出需求模式会取消等待重试的 scan，后续普通任务不受迟到续办影响",
		async (t: Context) => {
			const scanMarker = "SCAN-INVALIDATED-ON-EXIT";
			let workerRequests = 0;
			let firstWorkerFailure = 0;
			let director = 0;
			const retryMs = 5000;
			const remote = provider(t, {
				http(request, index) {
					const input = JSON.stringify(request.body.input);
					if (request.body.model === "e2e-worker") {
						workerRequests++;
						firstWorkerFailure ||= performance.now();
						return refusal(403, "Permission denied by model provider");
					}
					if (input.includes("NORMAL-TASK-AFTER-REQUIREMENTS")) return answer("NORMAL-TASK-SUCCEEDED", index);
					if (++director === 1)
						return sse(
							toolEvents(
								"vibe_spawn",
								JSON.stringify({
									cli: "scan",
									name: "fixture-scan",
									prompt: scanMarker,
								}),
								"resp_spawn_scan",
								"call_scan",
							),
						);
					return answer("SCAN-DISPATCHED", index);
				},
			});
			await configure(t, remote.url, {
				composer: { predictions: false },
				task: { agentModelOverrides: { scan: "openai/e2e-worker" } },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: retryMs, modelFallback: false },
			});
			const ui = await terminal(t, [...startup, "--max-context", "30k"], { cols: 135, rows: 38 });
			await ui.wait(/e2e-main/i);
			await ui.type("/requirements Start the isolated scan and return to the editor.");
			await ui.keys("enter");
			await ui.wait("SCAN-DISPATCHED");
			await t.wait(() => workerRequests > 0, "scan 模拟服务实际收到第一条请求并返回 403");
			const first = remote.requests.find(request => request.body.model === "e2e-worker");
			t.check(
				JSON.stringify(first?.body.input).includes(scanMarker),
				"失败者确实是进入需求模式后派发的 scan",
				first?.bodyBytes,
			);
			const requestsBeforeExit = workerRequests;
			await ui.type("/requirements");
			await ui.keys("enter");
			await ui.wait("/requirements mode disabled.");
			t.check(performance.now() < firstWorkerFailure + retryMs, "在原定等待到期前退出模式", {
				requestsBeforeExit,
				workerRequests,
			});
			await ui.type("NORMAL-TASK-AFTER-REQUIREMENTS");
			await ui.keys("enter");
			await ui.wait("NORMAL-TASK-SUCCEEDED");
			await t.wait(
				() => performance.now() >= firstWorkerFailure + retryMs * 2,
				"观察窗口已跨过原定重试时间",
				retryMs * 2,
			);
			t.equal(workerRequests, requestsBeforeExit);
			const last = remote.requests.at(-1);
			t.check(
				JSON.stringify(last?.body.input).includes("NORMAL-TASK-AFTER-REQUIREMENTS") &&
					!(Array.isArray(last?.body.tools) && last.body.tools.some(tool => tool.name === "vibe_spawn")),
				"退出后最终请求使用普通工具表且没有旧工作者续办",
				last?.body.model,
			);
		},
		{ timeoutMs: 40_000 },
	),
];
