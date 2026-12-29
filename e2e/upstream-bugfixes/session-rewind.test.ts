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
	const requests = await loopbackModel(t, t.profile, undefined, ["text", "image"]);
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
	...(["空输入", "文字草稿", "图片草稿"] as const).map(kind =>
		test(`/tree 回到用户提示时${kind === "空输入" ? "空输入恢复原提示" : `保留${kind}`}`, async (t: Context) => {
			const { ui, sendDraft } = await openSession(t);
			if (kind === "文字草稿") await ui.type("Unsent draft");
			if (kind === "图片草稿") {
				const image = path.join(t.cwd, "draft.png");
				await Bun.write(
					image,
					Buffer.from(
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1sAAAAASUVORK5CYII=",
						"base64",
					),
				);
				await ui.paste(image);
				await ui.wait(/\u{1F4F7}|\[Image #1|draft\.png/u);
			}
			if (kind === "空输入") await submit(ui, "/tree");
			else await ui.keys("shift+tab");
			await ui.wait("Session Tree");
			await ui.type("unanswered");
			await ui.wait(/Search: unanswered/);
			await ui.keys("enter");
			await ui.wait("Navigated to selected point");
			const content = await sendDraft();
			t.equal(content.includes(unanswered), kind === "空输入");
			if (kind === "文字草稿") t.check(content.includes("Unsent draft"), "保留未发送文字", content);
			if (kind === "图片草稿") t.equal(content.match(/data:image\//g)?.length, 1);
		}),
	),
];
