import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import {
	answer,
	command,
	configure,
	type ObjectFrame,
	prompt,
	provider,
	refusal,
	replies,
	result,
	startup,
} from "./fixture";

const slowTask = "RECOVERING-WORKER-ASSIGNMENT";
const fastTask = "HEALTHY-WORKER-ASSIGNMENT";
const grandchildTask = "NESTED-WORKER-ASSIGNMENT";
const agents = "bounded-worker";
const task = (name: string, assignment: string) => ({
	name,
	agent: agents,
	task: assignment,
	solutionSpace: "One known result",
});

export default [
	test(
		"并行与嵌套子代理继承窗口，故障工作者独立续办，不重派成功工作者",
		async (t: Context) => {
			let fast = 0;
			let slow = 0;
			let nested = 0;
			let main = 0;
			const remote = provider(t, {
				async http(request, index) {
					const input = JSON.stringify(request.body.input);
					if (request.body.model === "e2e-main") {
						if (++main === 1) {
							return sse(
								toolEvents(
									"task",
									JSON.stringify({
										context: "Run both synthetic jobs",
										tasks: [task("Recovering", slowTask), task("Healthy", fastTask)],
									}),
									"resp_batch",
									"call_batch",
								),
							);
						}
						if (input.includes("SLOW-COMPLETED") && input.includes("FAST-COMPLETED"))
							return answer("BOTH-JOBS-COMPLETED", index);
						return refusal(400, "Both job results required");
					}
					if (input.includes(grandchildTask) && !input.includes(slowTask)) {
						return ++nested === 1
							? refusal(403, "Permission denied by model provider")
							: answer("NESTED-COMPLETED", index);
					}
					if (input.includes(fastTask)) {
						fast++;
						return answer("FAST-COMPLETED", index);
					}
					if (input.includes(slowTask)) {
						slow++;
						if (slow === 1) {
							await t.wait(() => fast > 0, "健康工作者在失败工作者仍阻塞时发送请求", 5000);
						}
						if (slow <= 3) return refusal(403, "Permission denied by model provider");
						if (slow === 4)
							return sse(
								toolEvents(
									"task",
									JSON.stringify({
										context: "Report the nested synthetic job result",
										tasks: [task("Nested", grandchildTask)],
									}),
									"resp_nested",
									"call_nested",
								),
							);
						if (input.includes("NESTED-COMPLETED")) return answer("SLOW-COMPLETED", index);
					}
					return refusal(400, "Unexpected worker request");
				},
			});
			await configure(t, remote.url, { task: { batch: true, maxConcurrency: 4, maxRecursionDepth: 3 } });
			await Bun.write(
				path.join(t.cwd, ".omp", "agents", `${agents}.md`),
				`---
name: ${agents}
description: Bounded recovery acceptance worker
model: openai/e2e-worker
blocking: true
tools: task, read
spawns: '*'
---
Complete the delegated assignment and report the result.
`,
			);
			const client = await rpc(t, [...startup, "--tools", "task,read", "--max-context", "30k"]);
			t.defer(() =>
				t.capture(
					"worker status",
					JSON.stringify({
						main,
						slow,
						fast,
						nested,
						events: client.events
							.filter(event =>
								["subagent_lifecycle", "tool_execution_end", "auto_retry_start"].includes(String(event.type)),
							)
							.slice(-16),
					}).slice(-12_000),
				),
			);
			await command(t, client, { type: "set_subagent_subscription", level: "events" });
			await prompt(t, client, "parallel", "Dispatch two fixture workers and report both verified results.");
			await result(t, client, "parallel");
			t.equal(await replies(t, client), ["BOTH-JOBS-COMPLETED"]);
			t.equal({ main, fast, slow, nested }, { main: 2, fast: 1, slow: 5, nested: 2 });
			const progress = client.events
				.filter(event => event.type === "subagent_progress")
				.map(event => (event.payload as ObjectFrame).progress as ObjectFrame);
			for (const suffix of ["Recovering", "Healthy", "Nested"]) {
				const reported = progress.filter(
					job => typeof job.id === "string" && job.id.endsWith(suffix) && job.contextWindow !== undefined,
				);
				t.check(
					reported.length > 0 && reported.every(job => job.contextWindow === 30_000),
					`RPC 工作者 ${suffix} 显示有效窗口 30000`,
					progress.map(job => [job.id, job.contextWindow]),
				);
			}
		},
		{ timeoutMs: 35_000 },
	),
];
