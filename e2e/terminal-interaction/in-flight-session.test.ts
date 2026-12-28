import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { heldReply, invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

export default (["/new", "/delete"] as const).map(command =>
	test(`Team 工作者仍在输出时执行 ${command}，切换会话前停止工作者`, async (t: Context) => {
		const startup = "Run the acceptance in-flight Team scenario.";
		const task = "Hold the acceptance Team worker open.";
		const reply = "Team fixture worker has started.";
		let opened = 0;
		let closed = 0;
		const agent = await localModel(t, ({ model, messages }) => {
			const user = messages.filter(message => message.role === "user").map(message => modelText(message.content));
			if (user.some(text => text.includes(task))) {
				opened++;
				return heldReply(model, "Worker is still streaming.", () => {
					closed++;
				});
			}
			if (!user.some(text => text.includes(startup))) return { content: "Background fixture request." };
			if (messages.some(message => message.role === "tool")) return { content: reply };
			return invokeTool("start-in-flight-worker", "vibe_spawn", {
				cli: "fast",
				name: "in-flight-worker",
				prompt: task,
			});
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
				retry: { enabled: false },
				task: { workerThreads: 0, prewalk: false, agentModelOverrides: { fast: model } },
			}),
		);
		const sessions = path.join(t.dir, "sessions");
		const ui = await openEditor(t, ["--session-dir", sessions]);
		await ui.wait("Plain Fixture");
		await submit(ui, `/team ${startup}`);
		await ui.wait(reply);
		await t.wait(() => opened === 1, "工作者真实模型流已打开且没有正常结束");
		const session = (await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }))).at(0);
		t.check(session, "原主会话已写入临时项目", session);

		await submit(ui, command);
		if (command === "/delete") {
			await ui.wait("Delete current session?");
			await ui.keys("enter");
			await t.wait(async () => !(await ui.screen()).includes("Delete current session?"), "拒绝后关闭删除确认");
			const unchanged = await ui.screen();
			t.check(
				unchanged.includes(reply) &&
					unchanged.includes("/team") &&
					closed === 0 &&
					(await Bun.file(session).exists()),
				"拒绝删除后原会话及工作者网络请求仍在",
				{ screen: unchanged, closed },
			);
			await submit(ui, "/delete");
			await ui.wait("Delete current session?");
			await ui.keys("up");
			await ui.keys("enter");
			await ui.wait("Session deleted");
		}
		await t.wait(async () => !(await ui.screen()).includes(reply), "旧对话已从新会话清除");
		await t.wait(() => closed === 1, "接受会话切换后工作者真实模型连接已取消", 5_000);
		t.equal(await Bun.file(session).exists(), command === "/new");
		t.equal(opened, 1);
	}),
);
