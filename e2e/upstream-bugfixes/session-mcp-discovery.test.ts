import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type Context, test } from "../helpers/suite";
import { runSessionSdk } from "./session-sdk";

export default [
	test("SDK 刷新 MCP 目录时撤销改为写入的只读工具，普通会话仍可用完整目录", async (t: Context) => {
		const stdout = await runSessionSdk(
			t,
			`
			const proxy = (name, mcpReadOnlyHint) => ({
				name: "mcp__fixture_" + name, label: name, description: name,
				mcpServerName: "fixture", mcpToolName: name, mcpReadOnlyHint,
				parameters: { type: "object", properties: {} },
				async execute() { return { content: [{ type: "text", text: name }] }; },
			});
			const results = [];
			for (const policy of [{ restrictToolNames: true, allowReadOnlyMCP: true }, { restrictToolNames: true }, {}]) {
				const { session } = await createAgentSession({
					cwd: process.cwd(), sessionManager: SessionManager.inMemory(process.cwd()),
					settings: Settings.isolated({ "models.offline": true }), enableMCP: false,
					enableLsp: false, disableExtensionDiscovery: true, toolNames: ["read"],
					mcpTools: [proxy("old", true)], ...policy,
				});
				try {
					const before = session.getEnabledToolNames().filter(name => name.startsWith("mcp__"));
					await session.refreshMCPTools([
						proxy("old", false), proxy("lookup", true), proxy("save", false), proxy("unknown"),
					]);
					const after = session.getEnabledToolNames().filter(name => name.startsWith("mcp__")).sort();
					results.push({ before, after, oldAvailable: !!session.getToolByName("mcp__fixture_old") });
				} finally {
					await session.dispose();
				}
			}
			console.log(JSON.stringify(results));`,
		);
		t.equal(JSON.parse(stdout.trim().split("\n").at(-1)!), [
			{ before: ["mcp__fixture_old"], after: ["mcp__fixture_lookup"], oldAvailable: false },
			{ before: [], after: [], oldAvailable: false },
			{
				before: ["mcp__fixture_old"],
				after: ["mcp__fixture_lookup", "mcp__fixture_old", "mcp__fixture_save", "mcp__fixture_unknown"],
				oldAvailable: true,
			},
		]);
	}),
	test("SDK 释放会话使尚在读取配置的 MCP 发现失效，新会话可正常连接", async (t: Context) => {
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(
			path.join(agent, "config.yml"),
			"models:\n  offline: true\nmcp:\n  shared: false\n  startupTimeoutMs: 0\n",
		);
		const marker = path.join(t.dir, "mcp-service-started");
		const wrapped = path.join(t.dir, "mcp-service.ts");
		await Bun.write(
			wrapped,
			`
import { createInterface } from "node:readline";
await Bun.write(${JSON.stringify(marker)}, "started");
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id == null) continue;
	const result = method === "initialize"
		? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "pending", version: "1" } }
		: { tools: [{ name: "ping", description: "Probe the local fixture", inputSchema: { type: "object" } }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}`,
		);
		const teardown = pathToFileURL(path.join(t.root, "packages/utils/src/postmortem.ts")).href;
		const fixtureConfig = JSON.stringify({
			mcpServers: { pending: { type: "stdio", command: process.execPath, args: [wrapped] } },
		});
		const stdout = await runSessionSdk(
			t,
			`
			import { quit } from ${JSON.stringify(teardown)};
			const cwd = process.cwd();
			const config = ${JSON.stringify(path.join(agent, "mcp.json"))};
			await Bun.write(config, ${JSON.stringify(fixtureConfig)});
			const open = (hasUI = false) => createAgentSession({
				cwd, enableMCP: true, hasUI, deferInteractiveStartupWork: hasUI, sessionManager: SessionManager.inMemory(cwd),
			});
			const old = await open(true);
			const manager = old.mcpManager;
			if (!manager) throw new Error("SDK did not return an MCP manager");
			// Public discovery starts reading the real configuration. Close its owner on
			// the same tick, so no callback from the asynchronous filesystem read has run yet.
			const discover = manager.discoverAndConnect({ startupTimeoutMs: 0 });
			await old.session.dispose();
			const stale = await discover;
			const launchedAfterClose = await Bun.file(${JSON.stringify(marker)}).exists();
			const fresh = await open();
			const launchedAfterOpen = await Bun.file(${JSON.stringify(marker)}).exists();
			const live = fresh.mcpManager;
			if (!live) throw new Error("Missing live MCP manager");
			const connected = live.getConnectionStatus("pending");
			const toggle = live.reconcileProjectConfig(false);
			await fresh.session.dispose();
			await toggle;
			const remaining = live.getConnectedServers();
			console.log(JSON.stringify({ launchedAfterClose, launchedAfterOpen, connected, remaining, stale: stale.connectedServers }));
			await quit(0);`,
		);
		t.equal(JSON.parse(stdout.trim().split("\n").at(-1)!), {
			launchedAfterClose: false,
			launchedAfterOpen: true,
			connected: "connected",
			remaining: [],
			stale: [],
		});
	}),
];
