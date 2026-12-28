import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

export default [
	test("撤销会话回退后，未收到回复的原提示仍作为独立历史消息发送给模型", async (t: Context) => {
		const config = path.join(t.dir, "rewind.yml");
		await Bun.write(config, "branchSummary:\n  enabled: false\n");
		const unanswered = "Previous unanswered rewind fixture";
		const followUp = "New follow-up after undo";
		const saved = await seedSession(t, unanswered);
		const requests = await loopbackModel(t);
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
		await ui.type("/rewind");
		await ui.keys("enter");
		await ui.wait("Rewind");
		await ui.keys("enter");
		await ui.wait("Rewound 1 turn");
		await ui.keys("alt+u");
		await ui.wait("Rewind undone");
		await ui.type(followUp);
		await ui.keys("enter");
		await ui.wait("Loopback reply");
		const turns = requests[0]?.messages.filter(message => message.role === "user") ?? [];
		t.equal(turns.length, 2);
		t.check(
			JSON.stringify(turns[0]?.content).includes(unanswered),
			"第一条历史用户消息仍是回退前未回答的提示",
			turns,
		);
		t.check(
			JSON.stringify(turns[1]?.content).includes(followUp) &&
				!JSON.stringify(turns[1]?.content).includes(unanswered),
			"新请求单独提交而不是复用回退时的草稿",
			turns,
		);
		await ui.close();
	}),
];
