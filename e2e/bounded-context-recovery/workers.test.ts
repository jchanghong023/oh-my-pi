import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, command, configure, type ObjectFrame, prompt, provider, replies, result, startup } from "./fixture";

const routeTask = "规划西湖游览路线，请另一位助手查询交通。";
const lunchTask = "推荐当地午餐。";
const grandchildTask = "查询到龙翔桥的地铁线路。";
const agents = "bounded-worker";
const task = (name: string, assignment: string) => ({
	name,
	agent: agents,
	task: assignment,
	solutionSpace: "One known result",
});

export default [
	test(
		"并行与嵌套子代理继承 30k 窗口并汇总两份行程建议",
		async (t: Context) => {
			const remote = provider(t, {
				http(request, index) {
					const input = JSON.stringify(request.body.input);
					if (request.body.model === "e2e-main") {
						if (index === 1) {
							return sse(
								toolEvents(
									"task",
									JSON.stringify({
										context: "Plan a weekend in Hangzhou",
										tasks: [task("Route", routeTask), task("Lunch", lunchTask)],
									}),
									"resp_batch",
									"call_batch",
								),
							);
						}
						if (input.includes("乘地铁一号线到龙翔桥游西湖") && input.includes("午餐推荐葱包桧"))
							return answer("乘地铁一号线到龙翔桥游西湖，午餐推荐葱包桧。", index);
						return answer("资料不足", index);
					}
					if (input.includes(grandchildTask) && !input.includes(routeTask)) {
						return answer("地铁一号线", index);
					}
					if (input.includes(lunchTask)) {
						return answer("午餐推荐葱包桧", index);
					}
					if (input.includes(routeTask)) {
						if (!input.includes("地铁一号线"))
							return sse(
								toolEvents(
									"task",
									JSON.stringify({
										context: "Find local transport options",
										tasks: [task("Nested", grandchildTask)],
									}),
									"resp_nested",
									"call_nested",
								),
							);
						if (input.includes("地铁一号线")) return answer("乘地铁一号线到龙翔桥游西湖", index);
					}
					return answer("没有相关信息", index);
				},
			});
			await configure(t, remote.url, { task: { batch: true, maxConcurrency: 4, maxRecursionDepth: 3 } });
			await Bun.write(
				path.join(t.cwd, ".omp", "agents", `${agents}.md`),
				`---
name: ${agents}
description: Travel planner
model: openai/e2e-worker
blocking: true
tools: task, read
spawns: '*'
---
Complete the delegated assignment and report the result.
`,
			);
			const client = await rpc(t, [...startup, "--tools", "task,read", "--max-context", "30k"]);
			await command(t, client, { type: "set_subagent_subscription", level: "events" });
			await prompt(t, client, "parallel", "请分派两位助手分别规划杭州的景点交通和午餐，汇总成一日游行程。");
			await result(t, client, "parallel");
			t.equal(await replies(t, client), ["乘地铁一号线到龙翔桥游西湖，午餐推荐葱包桧。"]);
			const progress = client.events
				.filter(event => event.type === "subagent_progress")
				.map(event => (event.payload as ObjectFrame).progress as ObjectFrame);
			for (const suffix of ["Route", "Lunch", "Nested"]) {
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
