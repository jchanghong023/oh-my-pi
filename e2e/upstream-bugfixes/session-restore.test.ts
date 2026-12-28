import * as path from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

export default [
	test(
		"限制一次只能恢复一个代理时，再次中断仍保留尚未启动的恢复任务",
		async (t: Context) => {
			const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
			await Bun.write(
				path.join(agent, "agents", "restore-fixture.md"),
				`---
name: restore-fixture
description: Complete a bounded local restoration scenario
model: ${MODEL}
tools: []
memory: false
---
Respond to the recovery fixture without using any external service.
`,
			);
			function launchConfig(slots: number) {
				const file = path.join(t.dir, `restore-${slots}.yml`);
				const value = `async:\n  maxJobs: ${slots}\ntask:\n  maxConcurrency: ${slots}\nmcp:\n  shared: false\nlsp:\n  shared: false\n`;
				return { file, value };
			}
			const many = launchConfig(2);
			const one = launchConfig(1);
			await Promise.all([Bun.write(many.file, many.value), Bun.write(one.file, one.value)]);
			const ids = ["RecoverA", "RecoverB"];
			const entered = [new Map<string, number>(), new Map<string, number>(), new Map<string, number>()];
			const firstGate = Promise.withResolvers<void>();
			const secondGate = Promise.withResolvers<void>();
			let phase = 0;
			let initialLaunches = 0;
			await loopbackModel(t, t.profile, async body => {
				const user = JSON.stringify(body.messages.filter(message => message.role === "user"));
				const worker = body.messages.some(
					message =>
						message.role === "system" &&
						JSON.stringify(message.content).includes("Respond to the recovery fixture"),
				);
				const id = worker ? /restore-child:(Recover[AB])/.exec(user)?.[1] : undefined;
				if (id) {
					const attempt = phase;
					const arrivals = entered[attempt]!;
					arrivals.set(id, (arrivals.get(id) ?? 0) + 1);
					if (attempt === 0) await firstGate.promise;
					if (attempt === 1) await secondGate.promise;
					return chatText(`Recovery complete ${id}`);
				}
				if (
					phase === 0 &&
					user.includes("Start both recoverable tasks") &&
					!body.messages.some(message => message.role === "tool")
				) {
					initialLaunches++;
					return chatTool(
						"task",
						{
							context: "Recover both unfinished workers",
							tasks: ids.map(name => ({
								name,
								agent: "restore-fixture",
								task: `restore-child:${name}`,
								solutionSpace: "Supply the assigned recovery marker",
							})),
						},
						"call_restore_batch",
					);
				}
				return chatText("Recovery parent response");
			});
			t.defer(() => {
				firstGate.resolve();
				secondGate.resolve();
			});
			const saved = await seedSession(t, "Earlier session for recovery fixture");
			const args = ["--offline", "--no-lsp", "--model", MODEL, "--tools", "task", "--yolo"];
			const opts = { env: { PI_NO_TITLE: "1", OMP_DAEMON_IDLE_GRACE_MS: "500" }, cols: 120, rows: 33 };
			const original = await terminal(t, [...args, "--resume", saved.file, "--config", many.file], opts);
			await original.wait("Earlier session for recovery fixture", 8_000);
			await original.type("Start both recoverable tasks");
			await original.keys("enter");
			await t.wait(() => entered[0]!.size === 2, "两个原始代理进入被阻塞的本地模型", 10_000);
			await original.close();
			firstGate.resolve();
			phase = 1;
			const interrupted = await terminal(t, [...args, "--restore", saved.file, "--config", one.file], opts);
			await t.wait(() => entered[1]!.size === 1, "第一次恢复占满唯一运行名额", 10_000);
			t.equal(entered[1]!.size, 1);
			await interrupted.close();
			secondGate.resolve();
			phase = 2;
			t.step("重新启动恢复，原有两个代理均应继续并独立落盘");
			const final = await terminal(t, [...args, "--restore", saved.file, "--config", many.file], opts);
			await t.wait(() => entered[2]!.size === 2, "第二次恢复的实际模型请求覆盖两个代理", 10_000);
			for (const id of ids) {
				const file = Bun.file(path.join(saved.file.slice(0, -6), `${id}.jsonl`));
				await t.wait(
					async () => (await file.exists()) && (await file.text()).includes(`Recovery complete ${id}`),
					`代理 ${id} 的恢复结果已写入自身历史`,
					5_000,
				);
			}
			await final.close();
			t.equal(
				[...entered[2]!].sort(([a], [b]) => a.localeCompare(b)),
				ids.map(id => [id, 1]),
			);
			t.equal(initialLaunches, 1);
		},
		{ timeoutMs: 50_000 },
	),
];
