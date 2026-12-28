import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { runSessionSdk, seedSession } from "./session-sdk";

export default [true, false].map(complete =>
	test(`回放旧工作池${complete ? "末项完成" : "仅部分提交"}的记录，${complete ? "不误报" : "仍显示真实"}中断`, async (t: Context) => {
		const config = path.join(t.dir, "legacy-replay.yml");
		await Bun.write(config, "mcp:\n  shared: false\nlsp:\n  shared: false\n");
		const saved = await seedSession(t, "View a historical worker fixture");
		const content = `LEGACY-WORKER-${complete ? "COMPLETE" : "PARTIAL"}-FIXTURE`;
		const file = path.join(saved.file.slice(0, -6), "LegacyWorker.jsonl");
		await runSessionSdk(
			t,
			`
			const [parent, file] = process.argv.slice(-2);
			const child = await SessionManager.open(file, undefined, undefined, {
				initialCwd: process.cwd(), parentSession: parent, suppressBreadcrumb: true,
			});
			const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
			const data = { conclusion: "Legacy item data" };
			const assistant = { role: "assistant", api: "openai-completions", provider: "session-fixture", model: "local-chat", usage };
			try {
				child.appendSessionInit({ systemPrompt: ["Historical fixture only"], task: "Legacy worker replay", tools: ["yield"], agent: "task", resolvedModel: ${JSON.stringify(MODEL)} });
				child.appendMessage({ role: "user", content: ${JSON.stringify(content)}, timestamp: 1 });
				child.appendMessage({ ...assistant, stopReason: "toolUse", content: [{ type: "toolCall", id: "submit", name: "yield", arguments: { key: 1, data } }], timestamp: 2 });
				child.appendMessage({ role: "toolResult", toolCallId: "submit", toolName: "yield", content: [{ type: "text", text: "Item 1 submitted." }], details: { status: "success", type: ["item1"], data, complete: ${complete} }, isError: false, timestamp: 3 });
				child.appendMessage({ ...assistant, stopReason: "aborted", errorMessage: "Request was aborted", content: [], timestamp: 4 });
				child.appendMessage({ role: "user", content: "Legacy replay tail marker", timestamp: 5 });
				await child.ensureOnDisk();
				await child.flush();
			} finally { await child.close(); }
		`,
			[saved.file, file],
		);
		const original = await Bun.file(file).text();
		const requests = await loopbackModel(t);
		const ui = await terminal(
			t,
			["--offline", "--no-lsp", "--model", MODEL, "--resume", saved.file, "--config", config],
			{
				env: { PI_NO_TITLE: "1" },
				cols: 110,
				rows: 35,
			},
		);
		await ui.wait("View a historical worker fixture", 7_000);
		await ui.keys("alt+a");
		await ui.wait("LegacyWorker", 6_000);
		await ui.keys("enter");
		const replay = await ui.wait("Legacy replay tail marker", 7_000);
		t.check(replay.includes(content), "聚焦旧子代理后实际显示其历史轮次，而不是主会话", replay);
		t.equal(replay.includes("Operation aborted"), !complete);
		await ui.close();
		t.equal(requests, []);
		const after = (await Bun.file(file).text())
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line));
		t.equal(
			after.filter(row => row.type === "message"),
			original
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line))
				.filter(row => row.type === "message"),
		);
	}),
);
