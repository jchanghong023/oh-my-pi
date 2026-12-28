import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";

export default [
	test(
		"恢复有代理历史的会话后同名新建自动避让；对两个代理追问仍只续写各自记录",
		async (t: Context) => {
			const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
			await Bun.write(path.join(agent, "config.yml"), "mcp:\n  shared: false\nlsp:\n  shared: false\n");
			await Bun.write(
				path.join(agent, "agents", "history-fixture.md"),
				`---
name: history-fixture
description: Keep local history isolated for follow-up
model: ${MODEL}
blocking: true
tools: []
memory: false
---
Identify history-fixture worker requests using this instruction.
`,
			);
			const replies: { marker: string; old: boolean; fresh: boolean }[] = [];
			await loopbackModel(t, t.profile, body => {
				const users = body.messages
					.filter(message => message.role === "user")
					.map(message => JSON.stringify(message.content));
				const last = users.at(-1) ?? "";
				if (
					body.messages.some(
						message =>
							message.role === "system" &&
							JSON.stringify(message.content).includes("Identify history-fixture worker requests"),
					)
				) {
					if (last.includes("ask-original") || last.includes("ask-new")) {
						const marker = last.includes("ask-original") ? "ORIGINAL-FOLLOW-UP" : "NEW-FOLLOW-UP";
						replies.push({
							marker,
							old: users.some(user => user.includes("original-work")),
							fresh: users.some(user => user.includes("new-work")),
						});
						return chatText(marker);
					}
					return chatText(last.includes("original-work") ? "ORIGINAL-RESULT" : "NEW-RESULT");
				}
				if (
					body.messages
						.slice(body.messages.findLastIndex(message => message.role === "user") + 1)
						.some(message => message.role === "tool")
				)
					return chatText("Parent result accepted");
				const original = last.includes("spawn-original");
				if (original || last.includes("spawn-new"))
					return chatTool(
						"task",
						{
							context: "Local history",
							tasks: [
								{
									name: "HistWorker",
									agent: "history-fixture",
									task: original ? "original-work" : "new-work",
									solutionSpace: "Reply without changing files",
								},
							],
						},
						original ? "call_old" : "call_new",
					);
				return chatText("Parent awaiting input");
			});
			const args = ["--offline", "--no-lsp", "--model", MODEL, "--tools", "task", "--yolo"];
			const opts = { env: { PI_NO_TITLE: "1", OMP_DAEMON_IDLE_GRACE_MS: "500" } };
			const first = await rpc(t, args, opts);
			t.equal((await first.send({ type: "prompt", message: "spawn-original" })).success, true);
			await t.wait(
				() => first.events.some(event => event.type === "session_settled"),
				"原同名代理完成并返回给其父会话",
				7_000,
			);
			const state = await first.send({ type: "get_state" });
			const source = state.data;
			t.check(
				state.success === true &&
					source &&
					typeof source === "object" &&
					"sessionFile" in source &&
					typeof source.sessionFile === "string",
				"RPC 会话状态给出持久化日志路径",
				state,
			);
			const parent = source.sessionFile;
			const old = path.join(parent.slice(0, -6), "HistWorker.jsonl");
			const newFile = path.join(parent.slice(0, -6), "HistWorker-2.jsonl");
			await first.close();
			const oldJournal = await Bun.file(old).text();
			t.check(oldJournal.includes("ORIGINAL-RESULT"), "原代理实际完成并有可恢复的日志", oldJournal);

			const next = await rpc(t, [...args, "--resume", parent], opts);
			t.equal((await next.send({ type: "prompt", message: "spawn-new" })).success, true);
			await t.wait(
				() => next.events.some(event => event.type === "session_settled"),
				"恢复的父会话中，新同名代理完成",
				8_000,
			);
			t.equal(await Bun.file(old).text(), oldJournal);
			const newJournal = await Bun.file(newFile).text();
			t.check(
				newJournal.includes("NEW-RESULT") && !newJournal.includes("ORIGINAL-RESULT"),
				"避让后新代理没有继承旧代理的对话",
				newJournal,
			);

			const rejected = await next.send({
				type: "steer_subagent",
				subagentId: "HistWorker",
				message: "Must not route to the new generation",
			});
			t.check(
				rejected.success === false && rejected.error === "Subagent not running: HistWorker",
				"仅运行中可用的 RPC 转向不会投递给新的同名代理",
				rejected,
			);
			t.equal(await Bun.file(old).text(), oldJournal);
			t.equal(await Bun.file(newFile).text(), newJournal);
			await next.close();
			const ui = await terminal(t, [...args, "--resume", parent], { ...opts, cols: 120, rows: 35 });
			await ui.wait("spawn-new", 7_000);
			for (const [id, previous, message, file, marker] of [
				["HistWorker", "ORIGINAL-RESULT", "ask-original", old, "ORIGINAL-FOLLOW-UP"],
				["HistWorker-2", "NEW-RESULT", "ask-new", newFile, "NEW-FOLLOW-UP"],
			] as const) {
				await ui.keys("alt+a");
				await ui.wait("HistWorker-2", 5_000);
				const selected = new RegExp(`(?:❯||>)\\s+\\S+\\s+${id}(?:\\s|$)`);
				await ui.keys("home");
				const first = await ui.wait(/(?:❯||>)\s+\S+\s+HistWorker(?:-2)?(?:\s|$)/, 4_000);
				if (!selected.test(first)) await ui.keys("end");
				await ui.wait(selected, 4_000);
				await ui.keys("enter");
				await ui.wait(new RegExp(`子代理\\s+${id}(?:\\s|$)`), 5_000);
				await ui.wait(previous, 4_000);
				await ui.type(message);
				await ui.wait(message, 4_000);
				await ui.keys("enter");
				await ui.wait(marker, 6_000);
				await t.wait(
					async () => (await Bun.file(file).text()).includes(marker),
					"追加回复写入指定实例的日志",
					6_000,
				);
				await ui.keys("escape");
				await ui.wait("spawn-new", 5_000);
			}
			t.equal(replies, [
				{ marker: "ORIGINAL-FOLLOW-UP", old: true, fresh: false },
				{ marker: "NEW-FOLLOW-UP", old: false, fresh: true },
			]);
			await ui.close();
		},
		{ timeoutMs: 40_000 },
	),
];
