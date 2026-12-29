import * as path from "node:path";
import { git, initGitProject } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { localModel, openEditor, saveModels, submit } from "./fixture";

const effort = /Reason Fixture[^\n]*[·⋅•][^\n]*\b(off|minimal|min|low|medium|med|high|xhigh|max)\b/;
const time = String.raw`\d+(?:\.\d+)?(?:ms|s)`;

export default [
	test("改绑 Shift+Right 时模型补全只调整候选的思考等级，关闭后再调整会话", async t => {
		const agent = await saveModels(t);
		await Bun.write(path.join(agent, "keybindings.yml"), '"app.thinking.cycle": shift+right\n');
		const ui = await openEditor(t, ["--no-session", "--model", "acceptance/reason-fixture", "--thinking", "low"]);
		await ui.wait(/Reason Fixture[^\n]*\blow\b/);
		await ui.type("^reason");
		await ui.wait(/Reason Fixture[\s\S]+Reason Fixture/);
		await ui.keys("shift+right");
		const popup = await ui.wait(/Thinking: default \[minimal\]/);
		const footer = popup.split("\n").find(row => /^[╭┌].*Reason Fixture/.test(row));
		t.equal(footer?.match(effort)?.[1], "low");
		await ui.keys("escape");
		await t.wait(async () => !(await ui.screen()).includes("Thinking:"), "Esc 单独送达并关闭模型补全");
		await ui.keys("ctrl+u");
		await t.wait(async () => !(await ui.screen()).includes("^reason"), "已清空模型补全草稿");
		await ui.keys("shift+right");
		const changed = await ui.wait(/Reason Fixture[^\n]*\bmed\b/);
		t.equal(changed.match(effort)?.[1], "med");
	}),
	test("Alt+E 在底栏切换思考等级，Ctrl+T 换成不支持思考的临时模型", async (t: Context) => {
		await saveModels(t);
		const ui = await openEditor(t, ["--no-session", "--model", "acceptance/reason-fixture", "--thinking", "low"]);
		const initial = await ui.wait(/Reason Fixture[^\n]*\blow\b/);
		t.equal(initial.match(effort)?.[1], "low");
		await ui.keys("alt+e");
		await t.wait(async () => {
			const level = (await ui.screen()).match(effort)?.[1];
			return level !== undefined && level !== "low";
		}, "同一模型的底栏思考等级发生变化");
		const changed = await ui.screen();
		t.equal(changed.match(effort)?.[1], "med");

		await ui.keys("ctrl+t");
		await ui.type("plain-fixture");
		await ui.wait("Plain Fixture");
		await ui.keys("enter");
		const switched = await ui.wait("Session-only model: acceptance/plain-fixture");
		const footer = switched.split("\n").findLast(row => row.includes("Plain Fixture"));
		t.check(
			footer &&
				!/\b(off|minimal|min|low|medium|med|high|xhigh|max)\b/.test(footer) &&
				!footer.includes("Reason Fixture"),
			"底栏显示不带思考后缀的新模型",
			switched,
		);
	}),
	test("底栏紧凑思考等级改用模型名前的图标，不追加等级文字", async (t: Context) => {
		const agent = await saveModels(t);
		const args = ["--no-session", "--model", "acceptance/reason-fixture", "--thinking", "low"];
		const standard = await openEditor(t, args);
		const before = await standard.wait(/Reason Fixture[^\n]*\blow\b/);
		const defaultPrefix = before.match(/(\S+)\s+Reason Fixture/)?.[1];
		t.check(defaultPrefix, "默认底栏包含模型图标与等级后缀", before);
		await standard.close();
		await Bun.write(path.join(agent, "config.yml"), "statusLine:\n  compactThinkingLevel: true\n");
		const compact = await openEditor(t, args);
		const after = await compact.wait("Reason Fixture");
		const frame = after.split("\n").findLast(row => row.includes("Reason Fixture"));
		const prefix = frame?.match(/(\S+)\s+Reason Fixture/)?.[1];
		t.check(
			prefix && prefix !== defaultPrefix && !effort.test(frame ?? ""),
			"等级图标替代默认模型图标，等级文字不再追加",
			frame,
		);
	}),
	test("空 @ 补全优先响应 Shift+Tab，退出补全后同一快捷键开关计划模式", async (t: Context) => {
		await saveModels(t);
		const ui = await openEditor(t, ["--no-session"]);
		await ui.wait("Plain Fixture");
		await ui.type("@");
		await ui.keys("shift+tab");
		const mention = await ui.wait("@ssh:");
		t.check(!mention.includes("Plan mode enabled"), "Shift+Tab 只反向选择补全类别，不开启计划模式", mention);
		await ui.keys("shift+tab");
		await ui.wait("@int:");
		for (let index = 0; index < "@int:".length; index++) await ui.keys("backspace");
		await t.wait(async () => !(await ui.screen()).includes("@int:"), "已清除补全草稿");
		await ui.keys("shift+tab");
		await ui.wait("Plan mode enabled. Plan file:");
		await ui.keys("shift+tab");
		const closed = await ui.wait("Plan mode disabled.");
		t.check(closed.includes("Plan mode disabled."), "同一个快捷键关闭计划模式", closed);
	}),
	test("Alt+P 隐藏或恢复详细模式的思考正文，不移除最终回答", async (t: Context) => {
		const thought = "This is the reasoning fixture paragraph.";
		const reply = "This is the final fixture answer.";
		await localModel(t, () => ({ reasoning_content: thought, content: reply }));
		const ui = await openEditor(t, ["--no-session", "--model", "acceptance/reason-fixture", "--thinking", "low"]);
		await ui.wait("Reason Fixture");
		await submit(ui, "/display detailed");
		await ui.wait("Tool activity: detailed");
		await submit(ui, "Check the displayed reasoning and answer");
		await ui.wait(reply);
		const initial = await ui.wait(thought);
		t.check(initial.includes(thought) && initial.includes(reply), "默认可同时看到思考正文和最终回答", initial);
		await ui.keys("alt+p");
		const hidden = await ui.wait("Thinking blocks: hidden");
		t.check(!hidden.includes(thought) && hidden.includes(reply), "隐藏思考后仍可读最终回答", hidden);
		await ui.keys("alt+p");
		await ui.wait("Thinking blocks: visible");
		const restored = await ui.wait(thought);
		t.check(restored.includes(reply), "显示开关恢复原思考正文和原最终回答", restored);
	}),
	test("计划模式显式绑定到 Alt+E 后优先于思考等级默认键", async t => {
		const agent = await saveModels(t);
		await Bun.write(path.join(agent, "keybindings.yml"), '"app.plan.toggle": alt+e\n');
		const ui = await openEditor(t, ["--no-session", "--model", "acceptance/reason-fixture", "--thinking", "low"]);
		await ui.wait(/Reason Fixture[^\n]*\blow\b/);
		await ui.keys("alt+e");
		const screen = await ui.wait("Plan mode enabled. Plan file:");
		t.equal(screen.match(effort)?.[1], "low");
	}),
	...[
		{ label: "默认轮末显示用时但不显示 Δ", settings: undefined, turn: true, delta: false },
		{ label: "单独设置旧用时开关不会显示 Δ", settings: { showTurnTime: true }, turn: true, delta: false },
		{
			label: "显式启用 Request delta 后显示 Δ",
			settings: { usage: { enabled: true, items: ["turn.time", "request.delta"] } },
			turn: true,
			delta: true,
		},
		{
			label: "关闭 Usage Lines 时隐藏轮末及请求用时",
			settings: { usage: { enabled: false, items: ["turn.time", "request.delta"] } },
			turn: false,
			delta: false,
		},
	].map(({ label, settings, turn, delta }) =>
		test(label, async (t: Context) => {
			let observed = false;
			const agent = await localModel(t, request => {
				observed ||= request.messages.some(
					message =>
						message.role === "user" && JSON.stringify(message.content).includes("Test one completed turn"),
				);
				return { content: "Terminal fixture completed." };
			});
			if (settings) await Bun.write(path.join(agent, "config.yml"), JSON.stringify({ display: settings }));
			const ui = await openEditor(t, ["--no-session"]);
			await ui.wait("Plain Fixture");
			if (!settings) {
				const welcome = await ui.wait(/提示：|新功能|请使用 Nerd Font 字体/);
				t.check(/提示：|新功能|请使用 Nerd Font 字体/.test(welcome), "默认欢迎区仍呈现中文提示", welcome);
			}
			await submit(ui, "/display detailed");
			await ui.wait("Tool activity: detailed");
			await submit(ui, "Test one completed turn");
			await ui.wait("Terminal fixture completed.");
			const turnTime = new RegExp(`\\b${time}[^\\n]*this turn`);
			const requestDelta = new RegExp(`Δ\\s*${time}`);
			if (turn) await ui.wait(turnTime);
			if (delta) await ui.wait(requestDelta);
			// Synchronize past the final reply and the accounting rows before checking hidden items.
			await submit(ui, "/maxconcurrency");
			const end = await ui.wait("Max concurrent tasks:");
			t.equal(observed, true);
			t.equal(turnTime.test(end), turn);
			t.equal(requestDelta.test(end), delta);
		}),
	),
	test("Git 底栏将同一文件的暂存与未暂存变更计为一次，隐藏计数仍保留变更颜色", async (t: Context) => {
		const agent = await saveModels(t);
		await initGitProject(t, "footer-branch", { "tracked.txt": "baseline\n" });
		const target = path.join(t.cwd, "tracked.txt");
		const clean = await openEditor(t, ["--no-session"]);
		function branchColor(ui: typeof clean, frame: string) {
			const rows = frame.split("\n");
			const row = rows.findLastIndex(line => line.includes("git footer-branch"));
			const line = rows[row]!;
			const col = Bun.stringWidth(line.slice(0, line.indexOf("footer-branch")));
			const cell = ui.cell(col, row);
			t.equal(cell?.text, "f");
			return cell?.fg;
		}
		const cleanFooter = await clean.wait("git footer-branch");
		t.check(!cleanFooter.includes("Changes:"), "干净分支没有变更计数", cleanFooter);
		const cleanColor = branchColor(clean, cleanFooter);
		await clean.close();
		await Bun.write(target, "staged change\n");
		await git(t, t.cwd, "add", "tracked.txt");
		await Bun.write(target, "unstaged change\n");
		const dirty = await openEditor(t, ["--no-session"]);
		const dirtyFooter = await dirty.wait(/git footer-branch[^\n]*Changes: \d+/);
		t.equal(dirtyFooter.match(/git footer-branch[^\n]*Changes: (\d+)/)?.[1], "1");
		const dirtyColor = branchColor(dirty, dirtyFooter);
		t.check(dirtyColor !== cleanColor, "有变更时分支颜色不同于干净分支", dirtyFooter);
		await dirty.close();
		await Bun.write(
			path.join(agent, "config.yml"),
			"statusLine:\n  segmentOptions:\n    git:\n      showStaged: false\n      showUnstaged: false\n      showUntracked: false\n",
		);
		const hidden = await openEditor(t, ["--no-session"]);
		const hiddenFooter = await hidden.wait("git footer-branch");
		t.check(!hiddenFooter.includes("Changes:"), "关闭计数后仅显示分支", hiddenFooter);
		t.equal(branchColor(hidden, hiddenFooter), dirtyColor);
	}),
	test("缩窄圆角输入框后仍能编辑多行粘贴草稿，放大恢复路径", async (t: Context) => {
		await saveModels(t);
		const ui = await openEditor(t, ["--no-session"]);
		await ui.wait(path.basename(t.cwd));
		await ui.paste("acceptance draft line A\nacceptance draft line B");
		const wide = await ui.wait(/acceptance draft line A[\s\S]*acceptance draft line B/);
		t.check(/[╭╮╰╯]/.test(wide), "普通终端默认使用圆角框", wide);
		await ui.resize(64, 24);
		await t.wait(async () => !(await ui.screen()).includes(path.basename(t.cwd)), "64 列默认紧凑底栏省略路径");
		await ui.type("!");
		const narrow = await ui.wait(/acceptance draft line A[\s\S]*acceptance draft line B!/);
		t.check(narrow.includes("Plain Fixture"), "窄窗保留模型段和可以继续编辑的两行草稿", narrow);
		await ui.resize(150, 40);
		const restored = await ui.wait(path.basename(t.cwd));
		t.check(
			/acceptance draft line A[\s\S]*acceptance draft line B!/.test(restored),
			"放大恢复路径，同时继续保留编辑内容",
			restored,
		);
	}),
];
