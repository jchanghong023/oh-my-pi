import * as path from "node:path";
import { submit, terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";
import { runSessionSdk, seedSession } from "./session-sdk";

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
			async function config(jobs: number, slots: number) {
				const file = path.join(t.dir, `restore-${jobs}-${slots}.yml`);
				await Bun.write(
					file,
					`async:\n  maxJobs: ${jobs}\ntask:\n  maxConcurrency: ${slots}\nmcp:\n  shared: false\nlsp:\n  shared: false\n`,
				);
				return file;
			}
			const ids = ["RecoverA", "RecoverB"];
			const entered: string[][] = [[], [], []];
			const gates = entered.map(() => Promise.withResolvers<void>());
			t.defer(() => gates.forEach(gate => gate.resolve()));
			let phase = 0;
			let initialLaunches = 0;
			await loopbackModel(t, t.profile, async body => {
				const user = JSON.stringify(body.messages.filter(message => message.role === "user"));
				const worker = body.messages.some(
					m => m.role === "system" && JSON.stringify(m.content).includes("Respond to the recovery fixture"),
				);
				const id = worker && /restore-child:(Recover[A-D])/.exec(user)?.[1];
				if (id) {
					const reply = `Recovery complete ${id}`;
					const followUp = body.messages.some(m => m.role === "assistant" && JSON.stringify(m).includes(reply));
					if (!followUp) entered[phase]!.push(id);
					await gates[phase]!.promise;
					return chatText(reply);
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
			const saved = await seedSession(t, "Earlier session for recovery fixture");
			const args = ["--offline", "--no-lsp", "--model", MODEL, "--tools", "task", "--yolo"];
			const opts = { env: { PI_NO_TITLE: "1", OMP_DAEMON_IDLE_GRACE_MS: "500" }, cols: 120, rows: 33 };
			const launch = async (jobs: number, slots: number) =>
				terminal(
					t,
					[...args, phase ? "--restore" : "--resume", saved.file, "--config", await config(jobs, slots)],
					opts,
				);
			const original = await launch(2, 2);
			await original.wait("Earlier session for recovery fixture", 8_000);
			await submit(original, "Start both recoverable tasks");
			await t.wait(() => new Set(entered[0]).size === 2, "两个原始代理进入被阻塞的本地模型", 10_000);
			await original.close();
			gates[0]!.resolve();
			const fileFor = (id: string) => path.join(saved.file.slice(0, -6), `${id}.jsonl`);
			await runSessionSdk(
				t,
				`let parentSession = process.argv.at(-1);
				for (const id of ["RecoverC", "RecoverD"]) {
					const file = path.join(parentSession.slice(0, -6), id + ".jsonl");
					const child = await SessionManager.open(file, undefined, undefined, { initialCwd: process.cwd(), parentSession, suppressBreadcrumb: true });
					const task = "restore-child:" + id;
					child.appendSessionInit({
						systemPrompt: ["Respond to the recovery fixture"], agent: "restore-fixture",
						resolvedModel: "${MODEL}", task, tools: [],
					});
					child.appendMessage({ role: "user", content: task, timestamp: Date.now() });
					await child.ensureOnDisk();
					await child.close();
					parentSession = file;
				}`,
				[fileFor("RecoverA")],
			);
			phase = 1;
			const interrupted = await launch(1, 1);
			await t.wait(() => entered[1]!.length > 0, "第一次恢复占满唯一运行名额", 10_000);
			t.equal(entered[1]!.length, 1);
			t.check(["RecoverD", "RecoverB"].includes(entered[1]![0]!), "只有不等待子任务的代理可以先运行", entered[1]);
			const pending = Bun.file(fileFor("RecoverA"));
			const beforeClose = await pending.text();
			await interrupted.close();
			t.equal(await pending.text(), beforeClose);
			gates[1]!.resolve();
			phase = 2;
			t.step("恢复时调低并发，嵌套代理必须先于等待它的父代理运行");
			const final = await launch(1, 2);
			await t.wait(() => entered[2]!.length > 0, "首个恢复代理占用后台名额", 10_000);
			await submit(final, "/maxconcurrency 1");
			await final.wait("Max concurrent tasks: 1");
			t.equal(entered[2]!.length, 1);
			gates[2]!.resolve();
			await t.wait(() => entered[2]!.length >= 4, "第二次恢复的首轮模型请求覆盖四个代理", 10_000);
			t.equal(
				entered[2]!.filter(id => id !== "RecoverB"),
				["RecoverD", "RecoverC", "RecoverA"],
			);
			for (const id of ids) {
				const file = Bun.file(fileFor(id));
				const sibling = ids.find(other => other !== id)!;
				await t.wait(
					async () => (await file.exists()) && (await file.text()).includes(`Recovery complete ${id}`),
					`代理 ${id} 的恢复结果已写入自身历史`,
					5_000,
				);
				t.check(!(await file.text()).includes(`Recovery complete ${sibling}`), "同批代理的恢复结果不串写", {
					id,
					sibling,
				});
			}
			await final.close();
			t.equal(entered[2]!.sort(), [...ids, "RecoverC", "RecoverD"]);
			t.equal(initialLaunches, 1);
		},
		{ timeoutMs: 50_000 },
	),
];
