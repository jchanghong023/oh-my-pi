import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

export default [
	test("/new 等待 Team 工作者收尾期间不能向旧会话写入 Plan", async (t: Context) => {
		const release = Promise.withResolvers<void>();
		let waiting = false;
		const gate = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			async fetch() {
				waiting = true;
				await release.promise;
				return new Response("released");
			},
		});
		t.defer(() => {
			release.resolve();
			gate.stop(true);
		});
		const extension = path.join(t.dir, "hold-worker.ts");
		await Bun.write(
			extension,
			`export default pi => {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind === "sub") await fetch(${JSON.stringify(gate.url.origin)});
  });
}`,
		);
		const agent = await localModel(t, ({ messages }) => {
			if (messages.some(message => message.role === "tool")) return { content: "Director finished AC-210." };
			if (messages.some(message => modelText(message.content).includes("AC-209"))) {
				return invokeTool("start-worker", "vibe_spawn", { cli: "fast", name: "held", prompt: "Wait for release." });
			}
			return { content: "Auxiliary request." };
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
				task: { workerThreads: 0, prewalk: false, agentModelOverrides: { fast: model } },
			}),
		);
		const id = crypto.randomUUID();
		const ui = await openEditor(t, [
			"--session-dir",
			path.join(t.dir, "sessions"),
			"--session-id",
			id,
			"--extension",
			extension,
		]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/team Start worker AC-209");
		await ui.wait("Director finished AC-210.");
		await t.wait(() => waiting, "工作者在启动钩子中等待");
		await submit(ui, "/new");
		await ui.wait("/team mode disabled.", 12_000);
		await ui.keys("shift+tab");
		const rejected = await ui.wait("Wait for the session change to finish");
		t.check(
			rejected.includes("Director finished AC-210.") && !rejected.includes("Plan mode enabled."),
			"切换完成前仍显示旧会话且未进入计划模式",
			rejected,
		);
		release.resolve();
		await t.wait(async () => !(await ui.screen()).includes("Director finished AC-210."), "新会话已接管");
		await submit(ui, `/resume ${id}`);
		const restored = await ui.wait("Director finished AC-210.");
		t.check(
			!restored.includes("Plan mode enabled.") && !restored.includes(" Plan >"),
			"旧会话未恢复为计划模式",
			restored,
		);
		await ui.keys("shift+tab");
		const enabled = await ui.wait("Plan mode enabled. Plan file:");
		t.check(enabled.includes("Director finished AC-210."), "切换结束后旧会话可以正常开启计划模式", enabled);
	}),
	test("扩展请求退出时保存正在录制的会话并交付一次退出通知", async (t: Context) => {
		const closed = path.join(t.dir, "shutdown.txt");
		const extension = path.join(t.dir, "exit-recording.ts");
		await Bun.write(
			extension,
			`import { appendFile } from "node:fs/promises";
export default pi => {
  pi.registerCommand("finish-recording", { handler(_args, ctx) { ctx.shutdown(); } });
  pi.on("session_shutdown", () => appendFile(${JSON.stringify(closed)}, "closed"));
}`,
		);
		await localModel(t, () => ({ content: "Recorded reply RC-301." }));
		const ui = await openEditor(t, ["--no-session", "--extension", extension], { TMP: t.dir, TEMP: t.dir });
		await ui.wait("Plain Fixture");
		await submit(ui, "/record");
		await ui.wait("Recording to ");
		await submit(ui, "Record the response");
		await ui.wait("Recorded reply RC-301.");
		await submit(ui, "/finish-recording");
		await t.wait(
			async () => (await Bun.file(closed).exists()) && (await Bun.file(closed).text()) === "closed",
			"扩展收到会话关闭通知",
		);
		t.equal(await Bun.file(closed).text(), "closed");
		const files = await Array.fromAsync(
			new Bun.Glob("omp-recordings/*.ompcast").scan({ cwd: t.dir, absolute: true }),
		);
		t.equal(files.length, 1);
		t.check((await Bun.file(files[0]!).text()).includes("RC-301"), "录制文件包含本轮回复", files);
	}),
];
