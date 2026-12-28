import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { acp } from "./session-acp";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

export default [
	test("本地 MCP 仍有相邻会话使用时不退出，最后一次 ACP 关闭等待服务释放", async (t: Context) => {
		const log = path.join(t.dir, "local-mcp-pids.jsonl");
		const worker = path.join(t.dir, "local-mcp.ts");
		const workStarted = path.join(t.dir, "mcp-in-flight");
		const workRelease = path.join(t.dir, "mcp-work-release");
		await Bun.write(
			worker,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
lines.on("line", async line => {
	const { id, method, params } = JSON.parse(line);
	if (id == null) return;
	let result = {};
	if (method === "initialize") {
		appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.pid) + "\\n");
		result = { protocolVersion: params.protocolVersion, serverInfo: { name: "local-fixture", version: "1" }, capabilities: { tools: {} } };
	}
	if (method === "tools/list") result = { tools: [{ name: "status", description: "Report service readiness", inputSchema: { type: "object" } }] };
	if (method === "tools/call") {
		await Bun.write(${JSON.stringify(workStarted)}, "tool request received");
		const deadline = Date.now() + 8000;
		while (!await Bun.file(${JSON.stringify(workRelease)}).exists() && Date.now() < deadline) await Bun.sleep(20);
		result = { content: [{ type: "text", text: "LOCAL-MCP-WORK-FINISHED" }] };
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`,
		);
		let sawResult = false;
		await loopbackModel(t, t.profile, body => {
			const result = body.messages.find(message => message.role === "tool");
			if (!result) return chatTool("mcp__local_status", {}, "call_local");
			sawResult = JSON.stringify(result.content).includes("LOCAL-MCP-WORK-FINISHED");
			return chatText("Request completed");
		});
		const { client, updates } = await acp(t, ["--model", MODEL, "--yolo"]);
		const options = {
			cwd: t.cwd,
			mcpServers: [{ name: "local", command: process.execPath, args: [worker], env: [] }],
		};
		const { sessionId: a } = await client.newSession(options);
		const { sessionId: b } = await client.newSession(options);
		await t.wait(async () => await Bun.file(log).exists(), "本地 MCP 服务收到初始化");
		const records = (await Bun.file(log).text()).trim().split("\n").map(Number);
		const live = [...new Set(records)].filter(running);
		t.equal(live.length, 1);
		const pid = live[0]!;
		const pending = client.prompt({
			sessionId: b,
			prompt: [{ type: "text", text: "Call the isolated MCP status tool" }],
		});
		void pending.catch(() => {}); // The awaited request below remains the assertion boundary.
		await t.wait(() => Bun.file(workStarted).exists(), "相邻会话的 MCP 请求已经在服务进程执行", 5_000);
		await client.closeSession({ sessionId: a });
		t.check(running(pid), "关闭第一个会话不能停止仍在为相邻会话执行工作的服务", pid);
		await Bun.write(workRelease, "continue");
		t.equal((await pending).stopReason, "end_turn");
		t.check(sawResult, "相邻会话收到先前已在途的同一 MCP 请求结果", sawResult);
		const start = updates.length;
		await client.prompt({ sessionId: b, prompt: [{ type: "text", text: "/mcp list" }] });
		const rows = updates
			.slice(start)
			.flatMap(({ update }) =>
				update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
					? [update.content.text]
					: [],
			)
			.join("\n");
		t.check(/local\s*\|\s*stdio\s*\|\s*connected\b/i.test(rows), "相邻会话仍报告本地服务已连接", rows);
		await client.closeSession({ sessionId: b });
		t.check(!running(pid), "最后一次关闭返回时子进程已退出，无需轮询等待", pid);
	}),
];
