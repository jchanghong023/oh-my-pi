import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { heldReply, localModel, modelText, openEditor, saveModels, submit } from "./fixture";

export default [
	test("内网默认不查询终端状态，手动命名仍更新终端标题", async (t: Context) => {
		const reply = "Intranet terminal status reply.";
		const held = "Keep the second synthetic turn running.";
		const streaming = "Second synthetic turn is streaming.";
		await localModel(t, ({ model, messages }) =>
			messages.some(message => message.role === "user" && modelText(message.content).includes(held))
				? heldReply(model, streaming, () => {})
				: { content: reply },
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")], { OMP_OFFLINE: "1" });
		await ui.wait("Plain Fixture");
		await submit(ui, "Observe the terminal Chrome during this synthetic turn.");
		await ui.wait(reply);
		const name = "Acceptance Intranet Terminal Title";
		await submit(ui, `/rename ${name}`);
		await ui.wait(`Session renamed to "${name}".`);
		const title = await ui.waitOsc(0, new RegExp(name));
		t.check(title.includes(name), "真实终端收到手动名称", title);
		const named = [...ui.osc(0)];
		const namesOnly = [...ui.osc(2)];
		await submit(ui, held);
		await ui.wait(streaming);
		t.equal(ui.osc(0), named);
		t.equal(ui.osc(2), namesOnly);
		t.equal(ui.osc(7501), []);
	}),
	test("开启 OSC 7501 每个启用周期只查询一次，确认支持后才报告", async t => {
		await saveModels(t);
		const config = path.join(t.dir, "terminal.yml");
		const configure = (enabled: boolean) => Bun.write(config, `terminal:\n  programStatus: ${enabled}\n`);
		await configure(false);
		const ui = await openEditor(t, ["--no-session", "--config", config]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/maxconcurrency");
		await ui.wait("Max concurrent tasks:");
		t.equal(ui.osc(7501), []);
		await configure(true);
		await ui.waitOsc(7501, "?");
		t.equal(ui.osc(7501), ["?"]);
		await ui.replyProgramStatus();
		await ui.waitOsc(7501, /^state=/);
		t.equal(ui.osc(7501).filter(record => record === "?").length, 1);
		await configure(false);
		await ui.waitOsc(7501, "state=clear");
		await configure(true);
		await t.wait(
			() => ui.osc(7501).filter(record => record === "?").length >= 2,
			"重新启用后再次从真实终端发出能力查询",
		);
		await submit(ui, "/maxconcurrency 8");
		await ui.wait("Max concurrent tasks: 8");
		const report = ui.osc(7501);
		t.equal(report.filter(record => record === "?").length, 2);
		t.equal(report.at(-1), "?");
	}),
	test("复用器窗格即使启用终端状态报告也不发送 OSC 7501 查询", async t => {
		const agent = await saveModels(t);
		await Bun.write(path.join(agent, "config.yml"), "terminal:\n  programStatus: true\n");
		const ui = await openEditor(t, ["--no-session"], { TMUX: "/tmp/acceptance-tmux,1,0" });
		await ui.wait("Plain Fixture");
		await submit(ui, "/maxconcurrency");
		await ui.wait("Max concurrent tasks:");
		t.equal(ui.osc(7501), []);
	}),
];
