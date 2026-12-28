import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { loopbackModel, MODEL } from "./session-loopback-model";

export default [
	test(
		"同进程十个 SDK 会话并发派发同名代理，结果不串话且关闭只回收自己的代理",
		async (t: Context) => {
			const count = 10;
			const gate = Promise.withResolvers<void>();
			const childRequests = new Map<number, number>();
			const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
			await Bun.write(path.join(agent, "config.yml"), "models:\n  offline: true\nmcp:\n  shared: false\n");
			await Bun.write(
				path.join(agent, "agents", "fixture.md"),
				`---
name: fixture
description: Reply to the isolated SDK task fixture
model: ${MODEL}
blocking: true
tools: []
memory: false
---
Return the fixture result without using any external service.
`,
			);
			await loopbackModel(t, t.profile, async body => {
				const user = JSON.stringify(body.messages.findLast(message => message.role === "user")?.content);
				const isWorker = body.messages.some(
					message =>
						message.role === "system" &&
						JSON.stringify(message.content).includes(
							"Return the fixture result without using any external service.",
						),
				);
				const child = isWorker && user?.match(/session-child:(\d+)/);
				let output = "Parent turn settled";
				if (child) {
					const index = Number(child[1]);
					childRequests.set(index, (childRequests.get(index) ?? 0) + 1);
					if (childRequests.size === count) gate.resolve();
					await gate.promise;
					output = `worker-reply-${index}-end`;
				} else {
					const parent = user?.match(/session-parent:(\d+)/);
					if (parent && !body.messages.some(message => message.role === "tool")) {
						return [
							{
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: `call_${parent[1]}`,
											type: "function",
											function: {
												name: "task",
												arguments: JSON.stringify({
													context: "Independent SDK projects",
													tasks: [
														{
															name: "Installer",
															agent: "fixture",
															task: `session-child:${parent[1]}`,
															solutionSpace: "Return the marked result",
														},
													],
												}),
											},
										},
									],
								},
								finish_reason: "tool_calls",
							},
						];
					}
				}
				return [
					{ delta: { role: "assistant", content: output }, finish_reason: null },
					{ delta: {}, finish_reason: "stop" },
				];
			});
			t.defer(() => gate.resolve());
			const result = await t.run(
				[process.execPath, path.join(import.meta.dir, "session-sdk-host.ts"), String(count)],
				{
					env: { PI_NO_TITLE: "1" },
				},
			);
			t.check(result.code === 0, "SDK 宿主正常结束，十个子代理可同时向本地模型发出请求", {
				result,
				children: [...childRequests],
			});
			const { before, ownResults, survivors, after } = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as {
				before: { id: string; parent: string; status: string }[];
				ownResults: { ok: boolean; others: boolean }[];
				survivors: string[];
				after: string[];
			};
			const parents = Array.from({ length: count }, (_, index) => `SdkParent${index}`);
			const workers = Array.from({ length: count }, (_, index) =>
				index === 0 ? "Installer" : `Installer-${index + 1}`,
			);
			t.equal(
				[...childRequests].sort(([a], [b]) => a - b),
				Array.from({ length: count }, (_, index) => [index, 1]),
			);
			t.equal(before.map(ref => ref.id).sort(), workers.sort());
			t.equal(before.map(ref => ref.parent).sort(), parents);
			t.check(
				before.every(ref => ref.status === "idle"),
				"任务完成后的各自代理保持可用",
				before,
			);
			t.equal(
				ownResults,
				parents.map(() => ({ ok: true, others: false })),
			);
			t.equal(survivors, parents.slice(1));
			t.equal(after, []);
		},
		{ timeoutMs: 50_000 },
	),
];
