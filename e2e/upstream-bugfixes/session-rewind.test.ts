import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

const unanswered = "Previous unanswered rewind fixture";

async function openSession(t: Context) {
	const config = path.join(t.dir, "rewind.yml");
	await Bun.write(config, "branchSummary:\n  enabled: false\ncomposer:\n  predictions: false\n");
	const saved = await seedSession(t, unanswered);
	const requests = await loopbackModel(t);
	const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
	await Bun.write(path.join(agent, "keybindings.yml"), '"app.session.tree": shift+tab\n');
	const ui = await terminal(
		t,
		["--offline", "--no-tools", "--model", MODEL, "--config", config, "--resume", saved.file],
		{
			env: { PI_NO_TITLE: "1" },
			cols: 120,
			rows: 40,
		},
	);
	await ui.wait(unanswered);
	async function sendDraft() {
		await ui.keys("end");
		await submit(ui, " edited-before-send");
		await ui.wait("Loopback reply");
		const users = requests.map(request => request.messages.filter(message => message.role === "user"));
		t.capture("提交的用户内容", JSON.stringify(users));
		t.equal(users.length, 1);
		const content = JSON.stringify(users[0]);
		t.equal(content.match(/edited-before-send/g)?.length, 1);
		await ui.close();
		return content;
	}
	return { ui, sendDraft };
}

export default [
	test("回退未回答的提示后，编辑并提交只发送一次", async (t: Context) => {
		const { ui, sendDraft } = await openSession(t);
		await submit(ui, "/rewind");
		await ui.wait("Rewind");
		await ui.keys("enter");
		const screen = await ui.wait("Rewound 1 turn");
		t.check(!screen.includes("Undo"), "回退不提供撤销按钮", screen);
		const content = await sendDraft();
		t.check(content.includes(unanswered), "原提示已恢复到可编辑输入框", content);
	}),
	test("从会话树回到用户提示，编辑并发送保留的草稿", async (t: Context) => {
		const { ui, sendDraft } = await openSession(t);
		await ui.type("Unsent draft");
		await ui.keys("shift+tab");
		await ui.wait("Session Tree");
		await ui.type("unanswered");
		await ui.wait(/Search: unanswered/);
		await ui.keys("enter");
		await ui.wait("Navigated to selected point");
		const content = await sendDraft();
		t.check(content.includes("Unsent draft") && !content.includes(unanswered), "提交保留的文字草稿", content);
	}),
];
