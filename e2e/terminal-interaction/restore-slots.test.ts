import * as path from "node:path";
import { test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { chatText, chatTool, loopbackModel, MODEL } from "../upstream-bugfixes/session-loopback-model";
import { seedSession } from "../upstream-bugfixes/session-sdk";

export default [
	test(
		"恢复任务和新派任务共用会话并发名额，扩容后仍按队列放行",
		async t => {
			const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
			await Bun.write(
				path.join(agent, "agents", "slot-worker.md"),
				`---
name: slot-worker
description: Complete a local queue assignment
model: ${MODEL}
tools: [read]
memory: false
---
Complete the assigned slot check.
`,
			);
			const config = path.join(t.dir, "slots.yml");
			const configure = (limit: number) =>
				Bun.write(
					config,
					`async:\n  maxJobs: 6\ntask:\n  maxConcurrency: ${limit}\nmcp:\n  shared: false\nlsp:\n  shared: false\n`,
				);
			const original = Promise.withResolvers<void>();
			const restored = new Map<string, PromiseWithResolvers<void>>();
			const initial = new Set<string>();
			const arrivals: string[] = [];
			const checkpoint = path.join(t.dir, "slot-checkpoint.txt");
			await Bun.write(checkpoint, "Slot execution checkpoint");
			let restarting = false;
			let dispatched = false;
			let scheduled = false;
			const launch = (names: string[], id: string) =>
				chatTool(
					"task",
					{
						context: "Complete the independent slot checks",
						tasks: names.map(name => ({
							name,
							agent: "slot-worker",
							task: `slot-check:${name}`,
							solutionSpace: "Report completion",
						})),
					},
					id,
				);
			await loopbackModel(t, t.profile, async ({ messages }) => {
				const users = JSON.stringify(messages.filter(message => message.role === "user"));
				const worker = users.includes("Begin slot checks")
					? undefined
					: /slot-check:(First|Second|Fresh)/.exec(users)?.[1];
				if (worker) {
					if (!restarting) {
						// A new transcript is lazy until the first assistant message.
						// Interrupt the next request, after a real tool round trip.
						if (!messages.some(message => message.role === "tool")) {
							return chatTool("read", { path: config }, `call_checkpoint_${worker}`);
						}
						initial.add(worker);
						await original.promise;
					} else {
						// Count actual worker tool round trips, not model requests that
						// also carry the assignment (e.g. after a worker has answered).
						const reached = messages.findLastIndex(
							message =>
								message.role === "tool" &&
								JSON.stringify(message.content).includes("Slot execution checkpoint"),
						);
						if (reached < 0) {
							return chatTool("read", { path: checkpoint }, `call_running_${worker}`);
						}
						if (reached > messages.findLastIndex(message => message.role === "assistant")) {
							arrivals.push(worker);
							if (worker !== "Fresh") {
								const gate = restored.get(worker) ?? Promise.withResolvers<void>();
								restored.set(worker, gate);
								await gate.promise;
							}
						}
					}
					return chatText(`Slot finished ${worker}`);
				}
				if (
					!restarting &&
					users.includes("Begin slot checks") &&
					!messages.some(message => message.role === "tool")
				) {
					return launch(["First", "Second"], "call_original");
				}
				if (restarting && users.includes("Add another check") && !dispatched) {
					dispatched = true;
					return launch(["Fresh"], "call_fresh");
				}
				if (
					dispatched &&
					messages.some(message => message.role === "tool" && JSON.stringify(message.content).includes("Fresh"))
				)
					scheduled = true;
				return chatText("Slot parent ready");
			});
			t.defer(() => {
				original.resolve();
				for (const gate of restored.values()) gate.resolve();
			});
			const saved = await seedSession(t, "Queue fixture ready");
			const args = ["--offline", "--no-lsp", "--model", MODEL, "--tools", "task,read", "--yolo", "--config", config];
			await configure(2);
			const first = await terminal(t, [...args, "--resume", saved.file]);
			await first.wait("Queue fixture ready");
			await first.type("Begin slot checks");
			await first.keys("enter");
			await t.wait(() => initial.size === 2, "两个任务都已开始", 10_000);
			for (const id of initial) {
				const transcript = Bun.file(path.join(saved.file.slice(0, -6), `${id}.jsonl`));
				await t.wait(
					async () => (await transcript.exists()) && (await transcript.text()).includes(`call_checkpoint_${id}`),
					`任务 ${id} 的中断前进度已落盘`,
				);
			}
			await first.close();
			original.resolve();
			restarting = true;
			await configure(1);
			const ui = await terminal(t, [...args, "--restore", saved.file]);
			await t.wait(() => arrivals.length > 0, "恢复任务占用唯一名额", 10_000);
			await ui.type("Add another check");
			await ui.keys("enter");
			await t.wait(() => scheduled, "主代理收到新任务已登记的结果", 10_000);
			t.equal(arrivals.length, 1);
			await ui.type("/maxconcurrency 2");
			await ui.keys("enter");
			await ui.wait("Max concurrent tasks: 2");
			await t.wait(() => arrivals.length >= 2, "扩容后放行排在前面的恢复任务");
			t.equal([...arrivals].sort(), ["First", "Second"]);
			// Only one release should be needed; keep the other restored task busy.
			restored.get(arrivals[0]!)!.resolve();
			const file = Bun.file(path.join(saved.file.slice(0, -6), "Fresh.jsonl"));
			await t.wait(
				async () => (await file.exists()) && (await file.text()).includes("Slot finished Fresh"),
				"释放名额后新任务完成并落盘",
				10_000,
			);
			t.equal(arrivals.length, 3);
			t.equal(arrivals[2], "Fresh");
			restored.get(arrivals[1]!)!.resolve();
			await ui.close();
		},
		{ timeoutMs: 55_000 },
	),
];
