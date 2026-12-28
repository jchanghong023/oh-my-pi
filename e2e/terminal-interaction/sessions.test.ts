import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { localModel, openEditor, submit } from "./fixture";

const reply = "Acceptance session original reply.";
const plain = "Plain Fixture";
const modeEntered = "/requirements mode enabled.";

export default [
	test("在需求模式新建会话，原对话仍可恢复但不重新进入已退出的模式", async (t: Context) => {
		await localModel(t, () => ({ content: reply }));
		const sessions = path.join(t.dir, "sessions");
		const ui = await openEditor(t, ["--session-dir", sessions]);
		await ui.wait(plain);
		await submit(ui, "Acceptance original prompt");
		await ui.wait(reply);
		await submit(ui, "/requirements");
		await ui.wait(modeEntered);
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes(reply), "新会话已清除旧回复");
		await ui.close();

		const resumed = await openEditor(t, ["--session-dir", sessions, "--continue"]);
		const history = await resumed.wait(reply);
		t.check(history.includes("Acceptance original prompt"), "继续时原有提示和回复均可读", history);
		await submit(resumed, "/requirements");
		const entered = await resumed.wait(modeEntered);
		t.check(entered.includes(modeEntered), "恢复后可开启需求模式，旧需求模式并未恢复", entered);
	}),
	test("删除持久化需求会话先确认，拒绝保留模式和记录，确认后删除", async (t: Context) => {
		await localModel(t, () => ({ content: reply }));
		const sessions = path.join(t.dir, "sessions");
		const original = await openEditor(t, ["--session-dir", sessions]);
		await original.wait(plain);
		await submit(original, "Acceptance original prompt");
		await original.wait(reply);
		await original.close();
		const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }));
		t.equal(files.length, 1);
		const file = files[0]!;
		const accessory = path.join(file.slice(0, -".jsonl".length), "local", "acceptance-attachment.txt");
		await Bun.write(accessory, "Belongs only to this session");
		const ui = await openEditor(t, ["--session-dir", sessions, "--continue"]);
		await ui.wait(reply);
		await submit(ui, "/requirements");
		await ui.wait(modeEntered);
		await submit(ui, "/delete");
		await ui.wait("Delete current session?");
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Delete current session?"), "默认拒绝后退出确认面板");
		const declined = await ui.screen();
		t.check(
			/\bPlain Fixture[^\n]*\/requirements\b/.test(declined) &&
				declined.includes(reply) &&
				(await Bun.file(file).exists()) &&
				(await Bun.file(accessory).exists()),
			"拒绝后仍在需求模式；原回复、记录及附件完好",
			declined,
		);

		await submit(ui, "/delete");
		await ui.wait("Delete current session?");
		await ui.keys("up");
		await ui.keys("enter");
		const deleted = await ui.wait("Session deleted");
		t.check(!deleted.includes(reply), "确认后新会话不显示旧回复", deleted);
		t.equal(await Bun.file(file).exists(), false);
		t.equal(await Bun.file(accessory).exists(), false);
	}),
	...[
		{ command: "/new", keep: false },
		{ command: "/delete", keep: true },
	].map(({ command, keep }) =>
		test(`在内存需求会话执行 ${command}，先退出模式并${keep ? "保留" : "清除"}原对话`, async t => {
			await localModel(t, () => ({ content: reply }));
			const ui = await openEditor(t, ["--no-session"]);
			await ui.wait(plain);
			await submit(ui, "Acceptance original prompt");
			await ui.wait(reply);
			await submit(ui, "/requirements");
			await ui.wait(modeEntered);
			await submit(ui, command);
			if (keep) await ui.wait("Nothing to delete (in-memory session)");
			else await t.wait(async () => !(await ui.screen()).includes(reply), "内存会话已替换");
			t.equal((await ui.screen()).includes(reply), keep);
			const notices = (await ui.screen()).split(modeEntered).length - 1;
			await submit(ui, "/requirements");
			await t.wait(
				async () => (await ui.screen()).split(modeEntered).length - 1 > notices,
				"可再次开启已退出的需求模式",
			);
		}),
	),
	test("公司内网终端仍可手动改名，重新打开会话时保留该名称", async (t: Context) => {
		await localModel(t, () => ({ content: reply }));
		const sessions = path.join(t.dir, "sessions");
		const env = { OMP_OFFLINE: "1" };
		const ui = await openEditor(t, ["--session-dir", sessions], env);
		await ui.wait(plain);
		await submit(ui, "Acceptance original prompt");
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
		t.check(restored.includes("Acceptance original prompt"), "选择手动命名的会话后恢复原对话", restored);
	}),
];
