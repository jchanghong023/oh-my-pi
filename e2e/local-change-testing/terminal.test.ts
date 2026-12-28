import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

export default [
	test("Windows 终端在指定目录执行命令，粘贴的草稿经按键编辑和缩放后保留", async (t: Context) => {
		const cwd = path.join(t.cwd, "conpty-target");
		const proof = "only-the-conpty-target-has-this-content";
		await Bun.write(path.join(cwd, "terminal-cwd-proof.txt"), `${proof}\n`);
		const ui = await terminal(t, ["--offline", "--no-session", "--no-extensions"], {
			cwd,
			env: { OMP_SKIP_SETUP: "1" },
			cols: 120,
			rows: 40,
		});

		t.step("在另一个临时工作目录输入本地命令，查看相对文件及退出码");
		await ui.wait("conpty-target");
		await ui.type("!! cat terminal-cwd-proof.txt; exit $((20 + 3))");
		await ui.wait("terminal-cwd-proof.txt; exit $((20 + 3))");
		await ui.keys("enter");
		await ui.wait(proof);
		const command = await ui.wait(/\bexit 23\b/);
		t.check(command.includes(proof), "屏幕同时显示目标目录的独有文件内容和退出码 23", command);

		t.step("粘贴两行草稿，确认换行没有提交输入");
		const left = `draft-start ${"paired words ".repeat(4)}left-edge`;
		const right = "right-edge-stays-with-this-draft";
		const line = `${left} ${right}`;
		await ui.paste(`${line}\nterminal-note`);
		const wide = await ui.wait(new RegExp(`${line}[^\\n]*\\n[^\\n]*terminal-note`));
		t.check(
			wide.split(left).length === 2 && wide.split("terminal-note").length === 2,
			"宽窗口只显示一份两行草稿，没有把第一行当作独立输入提交",
			wide,
		);

		t.step("缩窄后草稿按词换行，左箭头将插入位置移到末尾字符前");
		await ui.resize(100, 30);
		await ui.wait(new RegExp(`${left}[^\\n]*\\n[^\\n]*${right}[^\\n]*\\n[^\\n]*terminal-note`));
		await ui.keys("left");
		await ui.type("X");
		const narrow = await ui.wait(new RegExp(`${left}[^\\n]*\\n[^\\n]*${right}[^\\n]*\\n[^\\n]*terminal-notXe`));
		t.check(!narrow.includes(line), "缩窄时首行拆为两行，左箭头后的 X 插入末尾字符之前", narrow);

		t.step("重新拉宽，编辑后的两行草稿保留一次");
		await ui.resize(120, 40);
		const restored = await ui.wait(new RegExp(`${line}[^\\n]*\\n[^\\n]*terminal-notXe`));
		t.check(
			restored.split(left).length === 2 && restored.split("terminal-notXe").length === 2,
			"重新拉宽后屏幕上只保留一份编辑后的草稿",
			restored,
		);
	}),
];
