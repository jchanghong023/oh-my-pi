import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	...["--pi", "--no-tools"].map(flag =>
		test(`${flag} 拒绝 /plan 后仍可编辑原草稿，不发送附带任务`, async (t: Context) => {
			const fixture = await localModel(t, () => modelReply("unexpected plan dispatch"), { plan: { enabled: true } });
			const ui = await terminal(t, [...fixture.args, "--no-session", flag], { cols: 120, rows: 36 });
			await ui.wait(/fixture/i);
			const draft = "/plan inspect the fixture without changing files";
			t.step("提交计划命令，等待拒绝提示，再继续编辑原草稿");
			await ui.type(draft);
			await ui.wait(draft);
			await ui.keys("enter");
			await ui.wait(`Plan mode is unavailable in a ${flag} session.`);
			await ui.wait(draft);
			await ui.keys("end");
			await ui.type(" and preserve evidence");
			const screen = await ui.wait(`${draft} and preserve evidence`);
			t.check(
				screen.includes(draft) && !screen.includes("unexpected plan dispatch"),
				"拒绝后原草稿可继续编辑，未产生模型回复",
				screen,
			);
			t.equal(fixture.requests, []);
		}),
	),
	test("光标回复紧跟 Esc 时关闭工具记录，缩放后仍能展开差异并恢复草稿", async (t: Context) => {
		const file = "cursor-regression.txt";
		const before = Array.from({ length: 36 }, (_, i) => `OLD-${i}`).join("\n") + "\n";
		const after = Array.from({ length: 36 }, (_, i) => `NEW-${i}`).join("\n") + "\n";
		await Bun.write(path.join(t.cwd, file), before);
		const fixture = await localModel(
			t,
			chat =>
				chat.messages.some(message => message.role === "tool")
					? modelReply("CURSOR_TEST_DONE")
					: modelReply("", { name: "write", args: { path: file, content: after } }),
			{
				display: { toolActivity: "compact" },
				tui: { resizeScrollback: "preserve" },
			},
		);
		// In-place resizing asks the external terminal for its cursor location;
		// the default on ConPTY can rebuild the entire owned grid instead.
		const ui = await terminal(t, [...fixture.args, "--no-session"], {
			cols: 120,
			rows: 40,
			env: { PI_TUI_RESIZE_IN_PLACE: "1" },
		});
		await ui.wait(/fixture/i);
		t.step("让环回模型调用真实写入工具，以生成会显示在工具历史中的磁盘变更");
		await ui.type("Update the isolated cursor regression file");
		await ui.keys("enter");
		await ui.wait("CURSOR_TEST_DONE");
		t.equal(await Bun.file(path.join(t.cwd, file)).text(), after);
		await ui.type("KEEP_CURSOR_DRAFT");
		await ui.wait("KEEP_CURSOR_DRAFT");
		await ui.keys("f4");
		const open = await ui.wait(/工具\s+1\/\d+/);
		t.check(open.includes(file), "实际工具历史列出写入的文件", open);
		t.step("将用户 Esc 和重新定尺寸触发的真实光标位置回复合并成一次 ConPTY 写入");
		await Promise.all([ui.escapeWithNextCursorReport(), ui.resize(100, 32)]);
		await t.wait(async () => {
			const screen = await ui.screen();
			return screen.includes("KEEP_CURSOR_DRAFT") && screen.includes("工具记录") && !/工具\s+1\/\d+/.test(screen);
		}, "Esc 关闭历史记录，光标回复未吞掉 Esc，草稿仍在");
		t.step("缩放回原尺寸，展开并关闭实际写入预览，然后编辑原草稿");
		await ui.resize(120, 40);
		await ui.keys("ctrl+o");
		const diff = await ui.wait(/NEW-\d+/);
		t.check(diff.includes(file) && diff.includes("KEEP_CURSOR_DRAFT"), "真实差异与原草稿在缩放后都可见", diff);
		await ui.keys("escape");
		await t.wait(async () => {
			const screen = await ui.screen();
			return screen.includes("KEEP_CURSOR_DRAFT") && !/NEW-\d+/.test(screen);
		}, "独立的 Esc 按键关闭写入预览并保留草稿");
		await ui.keys("end");
		await ui.type("_EDITED");
		const closed = await ui.wait("KEEP_CURSOR_DRAFT_EDITED");
		t.check(!/NEW-\d+/.test(closed), "关闭差异后仍能继续编辑草稿", closed);
	}),
];
