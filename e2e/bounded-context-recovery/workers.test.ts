import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { checkUpload, codexGateway } from "./codex";
import {
	answer,
	command,
	configure,
	content,
	type ObjectFrame,
	prompt,
	provider,
	replies,
	type RequestFrame,
	result,
} from "./fixture";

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

export default [false, true].map(codex =>
	test(
		`${codex ? "Codex" : "Responses"} 并行与嵌套子代理使用各自模型窗口并汇总两份行程建议`,
		async (t: Context) => {
			const conversations: RequestFrame[] = [];
			const labels: string[] = [];
			function http(request: RequestFrame, index: number) {
				const items = request.body.input as ObjectFrame[];
				const input = JSON.stringify(items);
				const last = items.at(-1);
				if (
					request.body.model === "e2e-main" &&
					last?.role === "user" &&
					input.includes("Output only the title wrapped in")
				) {
					const assignment = content(last).match(/^<user>\n(.+)\n<\/user>$/)?.[1];
					if (assignment) {
						labels.push(assignment);
						return answer("<title>杭州行程建议</title>", index);
					}
				}
				conversations.push(request);
				if (request.body.model === "e2e-main") {
					if (conversations.length === 1) {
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
			}
			const settings = { task: { batch: true, maxConcurrency: 4, maxRecursionDepth: 3 } };
			const gateway = codex ? await codexGateway(t, http, undefined, settings) : undefined;
			const providerName = gateway ? "openai-codex" : "openai";
			if (gateway) {
				const file = Bun.file(path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"));
				const config = await file.json();
				const models = config.providers[providerName].models;
				models.push({ ...models[0], id: "e2e-worker", name: "e2e-worker", contextWindow: 128_000 });
				await Bun.write(file, JSON.stringify(config));
			} else {
				await configure(t, provider(t, { http }).url, settings);
			}
			await Bun.write(
				path.join(t.cwd, ".omp", "agents", `${agents}.md`),
				`---
name: ${agents}
description: Travel planner
model: ${providerName}/e2e-worker
blocking: true
tools: task, read
spawns: '*'
---
Complete the delegated assignment and report the result.
`,
			);
			const client = await rpc(gateway?.context ?? t, [
				"--model",
				`${providerName}/e2e-main`,
				"--no-title",
				"--no-lsp",
				"--no-context-files",
				"--tools",
				"task,read",
				"--max-context",
			]);
			await command(t, client, { type: "set_subagent_subscription", level: "events" });
			await prompt(t, client, "parallel", "请分派两位助手分别规划杭州的景点交通和午餐，汇总成一日游行程。");
			await result(t, client, "parallel");
			const state = await command(t, client, { type: "get_state" });
			t.equal((state.contextUsage as ObjectFrame).contextWindow, 480_000);
			t.equal(await replies(t, client), ["乘地铁一号线到龙翔桥游西湖，午餐推荐葱包桧。"]);
			if (gateway) {
				t.equal(gateway.socket.upgrades.length, 0);
				t.equal(gateway.summaries.length, 0);
				t.equal(
					conversations.map(frame => frame.body.model),
					["e2e-main", "e2e-worker", "e2e-worker", "e2e-worker", "e2e-worker", "e2e-main"],
				);
				t.equal(labels.sort(), [routeTask, lunchTask, grandchildTask].sort());
				for (const frame of conversations) await checkUpload(t, frame, 22);
				for (const frame of gateway.http) {
					t.check(frame.wireBytes! <= 100_000, "含子任务标题在内的所有上传均不超过 100000 字节", frame.wireBytes);
				}
			}
			const progress = client.events
				.filter(event => event.type === "subagent_progress")
				.map(event => (event.payload as ObjectFrame).progress as ObjectFrame);
			for (const suffix of ["Route", "Lunch", "Nested"]) {
				const reported = progress.filter(
					job => typeof job.id === "string" && job.id.endsWith(suffix) && job.contextWindow !== undefined,
				);
				t.check(
					reported.length > 0 && reported.every(job => job.contextWindow === 128_000),
					`RPC 工作者 ${suffix} 显示自身模型窗口 128000`,
					progress.map(job => [job.id, job.contextWindow]),
				);
			}
		},
		{ timeoutMs: 35_000 },
	),
);
