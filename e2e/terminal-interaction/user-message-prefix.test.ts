import { unlink } from "node:fs/promises";
import * as path from "node:path";
import { modelBlocked, modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { initGitProject } from "../helpers/project";
import { test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { modelText } from "./fixture";

interface Entry {
	message?: { role: string; content: unknown; stopReason?: string };
}

function showsInOrder(screen: string, messages: string[]): boolean {
	let offset = 0;
	for (const line of messages.flatMap(message => message.split("\n")).filter(Boolean)) {
		const index = screen.indexOf(line, offset);
		if (index === -1) return false;
		offset = index + line.length;
	}
	return true;
}

export default [
	test(
		"同一终端会话随 USER.md 的新建、修改和删除提交消息并保留历史原文",
		async t => {
			await initGitProject(t, "prefix");
			const prefixFile = path.join(t.cwd, "USER.md");
			const id = crypto.randomUUID();
			const ui = await terminal(t, ["--no-title", "--no-tools", "--session-id", id], { cols: 150, rows: 100 });
			const startup = await ui.wait(new RegExp(`π-${t.profile} >|No model selected\\.`), 15_000);
			if (modelBlocked(startup) || startup.includes("No model selected.")) t.block("无法选用 opencode-go/free");

			const glob = new Bun.Glob(`*_${id}.jsonl`);
			const sessions = modelSessionDirectory(t);
			let journal: string | undefined;
			const readMessages = async () => {
				if (!journal) [journal] = glob.scanSync({ cwd: sessions, absolute: true });
				return journal ? (await modelSessionEntries<Entry>(journal)).flatMap(entry => entry.message ?? []) : [];
			};
			const history: string[] = [];
			const rounds = [
				{ step: "前缀文件缺失", code: "NONE" },
				{ step: "新建前缀文件", code: "CEDAR", prefix: "Code: CEDAR\n\nFirst template: {{message}}" },
				{ step: "修改前缀文件", code: "MAPLE", prefix: "Code: MAPLE\n\nUpdated template: {{message}}" },
				{ step: "原始输入含正斜杠", code: "NONE", label: "4/6" },
				{ step: "输入中已包含完整前缀", code: "NONE", prefix: "Reply with the Code value", alreadyIncluded: true },
				{ step: "删除前缀文件", code: "NONE", remove: true },
			];
			for (const [index, { step, code, prefix, label, remove, alreadyIncluded }] of rounds.entries()) {
				t.step(step);
				if (prefix) await Bun.write(prefixFile, prefix);
				if (remove) await unlink(prefixFile);
				const input = `Check ${label ?? index + 1}: Reply with the Code value from this message only, or NONE if it has no Code line.`;
				const expected = prefix && !alreadyIncluded ? `${prefix}\n\n${input}` : input;
				history.push(expected);
				await submit(ui, input);
				await t.wait(async () => {
					const messages = await readMessages();
					if (messages.filter(message => message.role === "user").length <= index) return false;
					const reply = messages.at(-1);
					if (reply?.role !== "assistant") return false;
					if (reply.stopReason === "error" && modelBlocked(JSON.stringify({ type: "message_end", message: reply }))) {
						t.block("没有可用的 opencode-go/free 免费候选或凭据");
					}
					t.equal(reply.stopReason, "stop");
					const text = modelText(reply.content);
					t.check(new RegExp(`\\b${code}\\b`, "i").test(text), `模型收到本次消息中的代码 ${code}`, text);
					return true;
				}, "当前轮真实模型回复");
				const screen = await ui.wait(input);
				t.check(showsInOrder(screen, [expected]), "聊天显示本轮完整用户消息", screen);
			}

			t.step("重放会话并核对保留的用户消息");
			await submit(ui, "/display detailed");
			const screen = await ui.wait("Tool activity: detailed");
			t.check(showsInOrder(screen, history), "历史按顺序保留各轮提交时的完整原文", screen);
			await ui.quit();
			const saved = (await readMessages()).filter(message => message.role === "user");
			t.equal(saved.map(message => modelText(message.content)), history);
		},
		{ kind: "model" },
	),
];
