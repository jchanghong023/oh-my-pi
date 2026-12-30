import * as nodePath from "node:path";
import { localModel, tool, type LocalModel, type Reply } from "../bundled-workflows/model-fixture";
import { test, type Context } from "../helpers/suite";
import { submit, terminal, type TerminalInput } from "../helpers/terminal";

interface VisibleTerminal extends TerminalInput {
	wait(text: string | RegExp): Promise<string>;
}

async function scriptedTurn(
	ui: VisibleTerminal,
	model: LocalModel,
	prompt: string,
	replies: Reply[],
): Promise<string[]> {
	const start = model.requests.length;
	const end = `TURN-END-${start}`;
	model.script(...replies, end);
	await submit(ui, prompt);
	await ui.wait(end);
	model.settled();
	return replies.map((_, index) => model.result(start + index + 1));
}
export default [
	test("PI 需求模式刷新公司知识库后委派 scan 查证原文及出处", async (t: Context) => {
		const model = await localModel(t, {
			mcp: { allowedServers: ["fixture"], enableProjectConfig: false },
			task: { agentModelOverrides: { scan: "e2e-local/fixture" } },
		});
		const called: { name?: string; arguments?: Record<string, unknown> }[] = [];
		const ref = `KB-REF-${crypto.randomUUID()}`;
		const value = `MCP-RESULT-${crypto.randomUUID()}`;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const message = (await request.json()) as {
					id?: number | string;
					method: string;
					params?: { name?: string; arguments?: Record<string, unknown> };
				};
				if (message.id === undefined) return new Response(null, { status: 202 });
				let result: unknown;
				switch (message.method) {
					case "initialize":
						result = {
							protocolVersion: "2025-11-25",
							capabilities: { tools: {} },
							serverInfo: { name: "fixture", version: "1" },
						};
						break;
					case "tools/list":
						result = {
							tools: [
								{
									name: "knowledge_search",
									description: "检索已发布的测试知识",
									inputSchema: {
										type: "object",
										properties: { query: { type: "string" } },
										required: ["query"],
									},
									annotations: { readOnlyHint: true },
								},
								{
									name: "knowledge_fetch",
									description: "按命中编号取回原文",
									inputSchema: {
										type: "object",
										properties: { ref: { type: "string" } },
										required: ["ref"],
									},
									annotations: { readOnlyHint: true },
								},
							],
						};
						break;
					case "tools/call": {
						called.push({ name: message.params?.name, arguments: message.params?.arguments });
						const search =
							message.params?.name === "knowledge_search" && message.params.arguments?.query === "夹具预检";
						const fetch = message.params?.name === "knowledge_fetch" && message.params.arguments?.ref === ref;
						result = search
							? { content: [{ type: "text", text: JSON.stringify({ ref, title: "预检规则" }) }] }
							: fetch
								? { content: [{ type: "text", text: `${value} 来源：kb://published/precheck#rule-3` }] }
								: { isError: true, content: [{ type: "text", text: "没有匹配的知识条目" }] };
						break;
					}
					default:
						return Response.json({
							jsonrpc: "2.0",
							id: message.id,
							error: { code: -32601, message: "Method not found" },
						});
				}
				return Response.json({ jsonrpc: "2.0", id: message.id, result });
			},
		});
		t.defer(() => {
			server.stop(true);
		});
		const url = `http://127.0.0.1:${server.port}/mcp`;
		const config = nodePath.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "mcp.json");
		await Bun.write(config, JSON.stringify({ mcpServers: { fixture: { type: "http", url } } }));
		const ui = await terminal(t, [...model.args, "--pi", "--max-context", "30k"], { env: model.env, cols: 135 });
		await ui.wait("Fixture Model", 10_000);
		await submit(ui, "/requirements");
		await ui.wait("/requirements mode enabled.");
		await submit(ui, "/mcp reload");
		await ui.wait("Reloaded knowledge base configuration for PI Requirements workers.", 10000);
		const marker = "MCP-READ-ONLY-SCAN";
		model.scriptWorker(
			marker,
			tool("mcp__fixture_knowledge_search", { query: "夹具预检" }),
			request => {
				const observed = /KB-REF-[a-f0-9-]{36}/.exec(JSON.stringify(request.messages.at(-1)?.content))?.[0];
				return tool("mcp__fixture_knowledge_fetch", { ref: observed ?? "missing-search-reference" });
			},
			request => {
				const observed = request.messages.at(-1)?.content;
				return `查证原文：${typeof observed === "string" ? observed : JSON.stringify(observed)}`;
			},
		);
		const research = await scriptedTurn(ui, model, "请让 scan 查证知识库中的夹具预检规则，附原文出处。", [
			tool("vibe_spawn", { cli: "scan", prompt: `${marker} 调用本例获授权的查询工具。` }),
			tool("vibe_wait", { timeout: 6 }),
		]);
		t.check(
			research.some(result => result.includes(value) && result.includes("kb://published/precheck#rule-3")),
			"原文及出处经 Vibe 交回",
			research,
		);
		t.equal(called, [
			{ name: "knowledge_search", arguments: { query: "夹具预检" } },
			{ name: "knowledge_fetch", arguments: { ref } },
		]);
		await submit(ui, "/requirements");
		await ui.wait("/requirements mode disabled.");
	}),
];
