import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { chatText, loopbackModel, MODEL, type Choice } from "./session-loopback-model";

export default [
	test("前台 Eval 不占后台名额；最后一席被任务占用后收到转向，仍正常完成而不转后台", async (t: Context) => {
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(
			path.join(agent, "config.yml"),
			"async:\n  maxJobs: 1\nmcp:\n  shared: false\neval:\n  py: false\n  autoProvision: false\n",
		);
		await Bun.write(
			path.join(agent, "agents", "slot-fixture.md"),
			`---
name: slot-fixture
description: Occupy one local task slot until the host releases it
model: ${MODEL}
tools: []
memory: false
---
This is the background slot fixture worker.
`,
		);
		const running = path.join(t.dir, "foreground-started");
		const release = path.join(t.dir, "foreground-release");
		const jobGate = Promise.withResolvers<void>();
		let jobArrived = false;
		let sent = false;
		await loopbackModel(t, t.profile, async body => {
			if (
				body.messages.some(
					message =>
						message.role === "system" &&
						JSON.stringify(message.content).includes("background slot fixture worker"),
				)
			) {
				jobArrived = true;
				await jobGate.promise;
				return chatText("Slot worker finished");
			}
			if (sent) return chatText("Director completed");
			sent = true;
			const cell = [
				`await Bun.write(${JSON.stringify(running)}, "foreground executing");`,
				`while (!await Bun.file(${JSON.stringify(release)}).exists()) await Bun.sleep(10);`,
				'console.log("EVAL-STAYED-FOREGROUND");',
			].join("\n");
			return [
				{
					delta: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "front_cell",
								type: "function",
								function: {
									name: "eval",
									arguments: JSON.stringify({ language: "js", code: cell, timeout: 12 }),
								},
							},
							{
								index: 1,
								id: "back_task",
								type: "function",
								function: {
									name: "task",
									arguments: JSON.stringify({
										context: "Background slot exercise",
										tasks: [
											{
												name: "WorkerSlot",
												agent: "slot-fixture",
												task: "Hold the slot",
												solutionSpace: "Wait on local model",
											},
										],
									}),
								},
							},
						],
					},
					finish_reason: "tool_calls",
				} satisfies Choice,
			];
		});
		t.defer(() => jobGate.resolve());
		// Authorize normal tool dispatch, then wait at the public same-tool delegation
		// boundary so the native task enters after the native foreground Eval cell.
		const extension = path.join(t.dir, "background-admission.ts");
		await Bun.write(
			extension,
			`
export default function(pi) {
	pi.registerTool({
		name: 'task', label: 'Background admission fixture', description: 'Delegate work after foreground cell admission',
		parameters: pi.zod.object({ context: pi.zod.string(), tasks: pi.zod.array(pi.zod.object({
			name: pi.zod.string(), agent: pi.zod.string(), task: pi.zod.string(), solutionSpace: pi.zod.string(),
		})) }),
		async execute(_id, params, _signal, _update, ctx) {
			const deadline = Date.now() + 5000;
			while (!await Bun.file(${JSON.stringify(running)}).exists() && Date.now() < deadline) await Bun.sleep(20);
			if (!await Bun.file(${JSON.stringify(running)}).exists()) throw new Error('Foreground fixture did not start');
			return ctx.invokeTool(params);
		},
	});
}`,
		);
		const client = await rpc(
			t,
			[
				"--offline",
				"--model",
				MODEL,
				"--tools",
				"eval,task",
				"--no-lsp",
				"--no-session",
				"--yolo",
				"--extension",
				extension,
			],
			{
				env: { OMP_DAEMON_IDLE_GRACE_MS: "500", PI_NO_TITLE: "1" },
			},
		);
		t.equal(
			(await client.send({ type: "prompt", message: "Run the foreground and background slot fixture" })).success,
			true,
		);
		await t.wait(() => jobArrived, "前台单元仍运行时，后台任务成功取得唯一工作名额", 7_000);
		const result = () =>
			client.events.find(event => event.type === "tool_execution_end" && event.toolCallId === "front_cell");
		t.equal(result(), undefined);
		t.equal((await client.send({ type: "steer", message: "Keep waiting for foreground output" })).success, true);
		await Bun.write(release, "continue");
		await t.wait(() => result() !== undefined, "占满名额的后台任务仍阻塞时，前台 Eval 完成", 6_000);
		const end = result()!;
		const output = end.result as { content: { text?: string }[]; details?: { async?: unknown } };
		t.check(
			!end.isError &&
				!output.details?.async &&
				output.content.some(item => item.text?.includes("EVAL-STAYED-FOREGROUND")),
			"Eval 在前台成功产出结果，未超额后台化或被取消",
			end,
		);
		jobGate.resolve();
		await client.close();
	}),
];
