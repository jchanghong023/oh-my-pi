import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { localModel, openEditor, submit } from "./fixture";

const reply = "Start by reviewing the release notes.";
const plain = "Plain Fixture";
const modeEntered = "/requirements mode enabled.";

export default [
	test("需求模式新建会话，再恢复原对话并确认删除", async (t: Context) => {
		await localModel(t, () => ({ content: reply }));
		const sessions = path.join(t.dir, "sessions");
		const ui = await openEditor(t, ["--session-dir", sessions]);
		await ui.wait(plain);
		await submit(ui, "Outline a release checklist");
		await ui.wait(reply);
		const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }));
		t.equal(files.length, 1);
		const file = files[0]!;
		await submit(ui, "/requirements");
		await ui.wait(modeEntered);
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes(reply), "新会话已清除旧回复");
		await ui.close();

		const resumed = await openEditor(t, ["--session-dir", sessions, "--continue"]);
		const history = await resumed.wait(reply);
		t.check(history.includes("Outline a release checklist"), "继续时原有提示和回复均可读", history);
		await submit(resumed, "/requirements");
		const entered = await resumed.wait(modeEntered);
		t.check(entered.includes(modeEntered), "恢复后可开启需求模式，旧需求模式并未恢复", entered);
		await submit(resumed, "/delete");
		await resumed.wait("Delete current session?");
		await resumed.keys("up");
		await resumed.keys("enter");
		const deleted = await resumed.wait("Session deleted");
		t.check(!deleted.includes(reply), "确认后新会话不显示旧回复", deleted);
		t.equal(await Bun.file(file).exists(), false);
	}),
	test("公司内网终端仍可手动改名，重新打开会话时保留该名称", async (t: Context) => {
		await localModel(t, () => ({ content: reply }));
		const sessions = path.join(t.dir, "sessions");
		const env = { OMP_OFFLINE: "1" };
		const ui = await openEditor(t, ["--session-dir", sessions], env);
		await ui.wait(plain);
		await submit(ui, "Outline a release checklist");
		await ui.wait(reply);
		await submit(ui, "/rename Intranet acceptance session");
		await ui.wait('Session renamed to "Intranet acceptance session".');
		await ui.close();
		const resumed = await openEditor(t, ["--session-dir", sessions], env);
		await resumed.wait(plain);
		await submit(resumed, "/resume");
		const list = await resumed.wait("Intranet acceptance session");
		t.check(list.includes("Intranet acceptance session"), "重新启动后会话选择器仍显示手动名称", list);
		await resumed.keys("enter");
		const restored = await resumed.wait(reply);
		t.check(restored.includes("Outline a release checklist"), "选择手动命名的会话后恢复原对话", restored);
	}),
];
