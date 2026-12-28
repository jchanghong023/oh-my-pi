import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { type Chat, provider, reply, text } from "../fast-exploration/provider";

export default ["goal", "goal-autopilot"].map(command =>
	test(`/${command} 手动压缩期间替换目标不丢失后续草稿、不把命令误发给模型`, async (t: Context) => {
		const sessions = nodePath.join(t.dir, "sessions");
		const prior = "Initial compaction fixture objective";
		const following = "Revised compaction fixture objective";
		const draft = "Unsubmitted fresh draft while the compactor is working";
		const release = Promise.withResolvers<void>();
		t.defer(() => release.resolve());
		const requests: Chat[] = [];
		let summary = false;
		const fixture = await provider(
			t,
			async chat => {
				if (
					chat.messages.some(message =>
						/structured handoff summary|Summarize user.AI coding-assistant conversations/.test(text(message)),
					)
				) {
					summary = true;
					await release.promise;
					return reply("Compacted fixture history with its original goal preserved.");
				}
				requests.push(chat);
				if (chat.messages.some(message => message.role === "user" && text(message).endsWith(following)))
					return reply("COMPACT-REPLACEMENT-RECEIVED");
				return reply(`COMPACT-SEED-REPLIED-${requests.length}`);
			},
			{ goal: { continuationModes: [] }, compaction: { enabled: false, keepRecentTokens: 0 } },
		);
		const ui = await terminal(t, [...fixture.args, "--session-dir", sessions], {
			env: fixture.env,
			rows: 52,
			cols: 140,
		});
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit(`/${command} ${prior}`);
		await ui.wait("COMPACT-SEED-REPLIED-1");
		for (let index = 2; index <= 3; index++) {
			await submit(`Fixture context sample ${index}: ${"nearby detail ".repeat(40)}`);
			await ui.wait(`COMPACT-SEED-REPLIED-${index}`);
		}
		await submit("/compact soft");
		await t.wait(() => summary, "正在真实发起 Soft 压缩模型请求");
		await submit(`/${command} set ${following}`);
		await ui.wait(following);
		await ui.type(draft);
		await ui.wait(draft);
		t.equal(requests.length, 3);
		release.resolve();
		await ui.wait("COMPACT-REPLACEMENT-RECEIVED");
		const visible = await ui.screen();
		t.check(visible.includes(draft), "压缩后命令已送达而新录入未发送的草稿仍在", visible);
		const last = requests.at(-1)!;
		const context = last.messages.map(text).join("\n");
		t.check(
			context.includes("Compacted fixture history") &&
				!context.includes(`/${command} set`) &&
				!context.includes(draft),
			"真实请求使用已提交的摘要与目标正文，未误发斜杠命令或未提交草稿",
			context.slice(-1000),
		);
		await ui.close();
		const saved = (await fs.readdir(sessions)).find(file => file.endsWith(".jsonl"));
		t.check(
			saved && (await Bun.file(nodePath.join(sessions, saved)).text()).includes('"type":"compaction"'),
			"实际会话持久化压缩结果",
			saved,
		);
	}),
);
