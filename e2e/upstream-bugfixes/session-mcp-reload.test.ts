import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { acp } from "./session-acp";

export default [
	test("ACP 重载、恢复与取消均尊重 MCP 来源和会话禁用选择", async (t: Context) => {
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(path.join(agent, "config.yml"), "mcp:\n  acpServers: [probe]\n");
		const requests: string[] = [];
		const probes: string[] = [];
		const pendingProbe = new Set<string>();
		const release = Promise.withResolvers<void>();
		let block = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const { id, method, params } = (await request.json()) as {
					id?: number;
					method: string;
					params: { protocolVersion: string };
				};
				if (id === undefined) return new Response(null, { status: 202 });
				const endpoint = new URL(request.url).pathname;
				// A legacy HTTP endpoint receives a throwaway handshake after discovery,
				// then a separate initialize for the live session. Cached eras skip the probe.
				if (method === "server/discover") {
					pendingProbe.add(endpoint);
					return new Response("Expected initialize", { status: 422 });
				}
				if (method === "initialize") {
					if (pendingProbe.delete(endpoint)) {
						probes.push(endpoint);
					} else {
						requests.push(endpoint);
						if (block) await release.promise;
					}
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion: params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: "probe", version: "1" },
						},
					});
				}
				return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
			},
		});
		t.defer(() => server.stop(true));
		const config = (source: string) =>
			JSON.stringify({ mcpServers: { probe: { type: "http", url: new URL(source, server.url).href } } });
		const user = path.join(agent, "mcp.json");
		const project = path.join(t.cwd, ".omp", ".mcp.json");
		await Bun.write(user, config("user"));
		await Bun.write(project, config("project"));
		const { client, updates } = await acp(t);
		const { sessionId } = await client.newSession({ cwd: t.cwd, mcpServers: [] });
		async function command(text: string) {
			const start = updates.length;
			const result = await client.prompt({ sessionId, prompt: [{ type: "text", text: `/mcp ${text}` }] });
			t.equal(result.stopReason, "end_turn");
			return updates
				.slice(start)
				.flatMap(({ update }) =>
					update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
						? [update.content.text]
						: [],
				)
				.join("\n");
		}
		t.equal(probes, ["/project"]);
		t.equal(requests, ["/project"]);
		await command("disable probe");
		await command("reload");
		t.equal(await Bun.file(user).text(), config("user"));
		t.equal((await Bun.file(project).json()).mcpServers.probe.enabled, false);
		t.equal(probes, ["/project"]);
		t.equal(requests, ["/project"]);
		// Legacy catalogs are cached by URL. Give each reconnect a cold endpoint
		// so a cache hit cannot hide an unwanted start or skip the cancellation gate.
		const disabled = await Bun.file(project).json();
		disabled.mcpServers.probe.url = new URL("project?enable", server.url).href;
		await Bun.write(project, JSON.stringify(disabled));
		await command("enable probe");
		t.equal((await Bun.file(project).json()).mcpServers.probe.enabled, true);
		t.equal(requests, ["/project", "/project"]);
		await client.resumeSession({
			sessionId,
			cwd: t.cwd,
			mcpServers: [{ name: "probe", type: "http", url: new URL("editor", server.url).href, headers: [] }],
		});
		t.equal(requests.at(-1), "/editor");
		await Bun.write(project, config("project?resume"));
		await command("reload");
		t.equal(requests.at(-1), "/editor");
		await command("disable probe");
		const before = requests.length;
		const probesBefore = probes.length;
		await client.resumeSession({ sessionId, cwd: t.cwd, mcpServers: [] });
		await command("reload");
		t.equal(requests.length, before);
		t.equal(probes.length, probesBefore);
		await command("enable probe");
		t.equal(requests.at(-1), "/project");
		await Bun.write(project, config("project?cancel"));
		block = true;
		const count = requests.length;
		const reload = client.prompt({ sessionId, prompt: [{ type: "text", text: "/mcp reload" }] });
		try {
			await t.wait(() => requests.length > count, "重载已进入 MCP 正式连接的初始化");
			await client.cancel({ sessionId });
			t.equal((await reload).stopReason, "cancelled");
		} finally {
			release.resolve();
		}
		const list = await command("list");
		t.check(list.includes("probe | http | not loaded"), "已取消的服务不再挂载", list);
		await client.closeSession({ sessionId });
	}),
];
