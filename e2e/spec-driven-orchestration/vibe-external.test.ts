import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [false, true].map(denied =>
	test(
		denied
			? "Vibe 的 fast 转送知识库拒绝原因，不扩大访问或执行写入"
			: "Vibe 的 fast 实际向隔离知识库走只读查询并向主会话回传出处",
		async (t: Context) => {
			const parent: Chat[] = [];
			const child: Chat[] = [];
			const invocations: { name?: string; arguments?: unknown }[] = [];
			const query = "Fixture retention period";
			const trace = crypto.randomUUID();
			const evidence = denied
				? `Access denied to published rule KB-422; missing read permission, trace ${trace}`
				: `Retain for 23 days, rule KB-422; trace ${trace}`;
			const kb = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (request.method !== "POST" || new URL(request.url).pathname !== "/mcp")
						return new Response(null, { status: 405 });
					const frame = (await request.json()) as {
						id?: number | string;
						method: string;
						params?: { name?: string; arguments?: unknown };
					};
					if (frame.id === undefined) return new Response(null, { status: 202 });
					let result: unknown;
					if (frame.method === "initialize")
						result = {
							protocolVersion: "2025-11-25",
							capabilities: { tools: {} },
							serverInfo: { name: "retention-fixture", version: "1" },
						};
					else if (frame.method === "tools/list")
						result = {
							tools: [
								{
									name: "lookup",
									description: "Read a published retention rule",
									annotations: { readOnlyHint: true },
									inputSchema: {
										type: "object",
										properties: { query: { type: "string" } },
										required: ["query"],
									},
								},
								{
									name: "modify",
									description: "Modify a retention rule",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: false },
								},
							],
						};
					else if (frame.method === "tools/call") {
						invocations.push({ name: frame.params?.name, arguments: frame.params?.arguments });
						result =
							frame.params?.name === "lookup"
								? { isError: denied, content: [{ type: "text", text: evidence }] }
								: { isError: true, content: [{ type: "text", text: "read-only fixture" }] };
					} else
						return Response.json({
							jsonrpc: "2.0",
							id: frame.id,
							error: { code: -32601, message: "Method not found" },
						});
					return Response.json({ jsonrpc: "2.0", id: frame.id, result });
				},
			});
			t.defer(() => {
				kb.stop(true);
			});
			const fixture = await provider(
				t,
				chat => {
					const names = tools(chat);
					if (names.includes("vibe_spawn")) {
						const nth = parent.push(chat);
						if (nth === 1)
							return reply("", [
								call("research", "vibe_spawn", {
									cli: "fast",
									name: "kb-research",
									prompt: `Read-only lookup: ${query}`,
								}),
							]);
						if (nth === 2)
							return reply("", [
								call("research-result", "vibe_wait", { sessions: ["kb-research"], timeout: 8 }),
							]);
						const seen = chat.messages.find(message => text(message).includes(evidence));
						return reply(seen ? "VIBE-KB-RECEIVED" : "VIBE-KB-NOT-RECEIVED");
					}
					child.push(chat);
					if (chat.messages.some(message => message.role === "tool" && text(message).includes(evidence)))
						return reply(evidence);
					const lookup = names.find(name => name.endsWith("lookup"));
					return lookup
						? reply("", [call("kb-lookup", lookup, { query })])
						: reply("The delegated worker has no knowledge connector.");
				},
				{ tools: { commands: false }, mcp: { allowedServers: ["fixture"] } },
			);
			await Bun.write(
				nodePath.join(t.cwd, ".omp", "mcp.json"),
				JSON.stringify({ mcpServers: { fixture: { type: "http", url: `${kb.url.origin}/mcp` } } }),
			);
			const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 50 });
			await ui.wait(/⬢ fixture/);
			await ui.type("/vibe Find the published fixture retention period using the project knowledge connector");
			await ui.keys("enter");
			await ui.wait(/VIBE-KB-(?:NOT-)?RECEIVED/);
			t.equal(invocations, [{ name: "lookup", arguments: { query } }]);
			t.check(
				parent.some(chat =>
					chat.messages.some(message => message.role === "tool" && text(message).includes(evidence)),
				),
				"源服务生成的实际出处或拒绝原因沿原派工结果传给主会话",
				parent.flatMap(chat => chat.messages.filter(message => message.role === "tool").map(text)),
			);
			t.check(
				child.some(chat =>
					chat.messages.some(message => message.tool_call_id === "kb-lookup" && text(message).includes(evidence)),
				),
				"不是主代理自查，fast 的会话真实取得 MCP 工具证据",
				child.map(chat => chat.messages.slice(-2)),
			);
		},
	),
);
