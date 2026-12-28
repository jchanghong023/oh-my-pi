import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { acp } from "./session-acp";

export default [
	test("ACP 查询 MCP 资源和提示时保留成功条目、报告失败且不泄露远端正文", async (t: Context) => {
		const marker = "private-error-fixture-only";
		t.secret(marker);
		let deniedRequests = 0;
		const denied = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				deniedRequests++;
				return Response.json(
					{ access_token: marker },
					{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
				);
			},
		});
		t.defer(() => denied.stop(true));
		const fixture = path.join(t.root, "packages/coding-agent/test/fixtures/delayed-catalog-mcp.ts");
		const locked = { name: "locked", type: "http" as const, url: new URL("/mcp", denied.url).href, headers: [] };
		const available = { name: "available", command: process.execPath, args: [fixture], env: [] };
		const { client, updates } = await acp(t);
		const { sessionId } = await client.newSession({ cwd: t.cwd, mcpServers: [available, locked] });
		async function catalog(sessionId: string, verb: string) {
			const start = updates.length;
			const before = deniedRequests;
			const result = await client.prompt({ sessionId, prompt: [{ type: "text", text: `/mcp ${verb}` }] });
			t.equal(result.stopReason, "end_turn");
			const output = updates
				.slice(start)
				.flatMap(({ update }) =>
					update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
						? [update.content.text]
						: [],
				)
				.join("\n");
			t.check(deniedRequests > before, "目录查询实际访问失败的本地 MCP 服务", deniedRequests - before);
			t.check(/locked:.*401/.test(output), "命令输出失败服务器名称和 HTTP 401", output);
			t.check(output.includes("/mcp reauth locked"), "命令提供针对失败服务器的授权排查入口", output);
			t.check(!output.includes(marker), "命令不输出远端错误正文中的敏感值", output);
			return output;
		}
		for (const [verb, item] of [
			["resources", "test://delayed-catalog"],
			["prompts", "delayed_prompt"],
		]) {
			const output = await catalog(sessionId, verb);
			t.check(output.includes(`available/${item}`), "同一命令仍显示可访问服务器的真实清单条目", output);
		}
		await client.closeSession({ sessionId });
		const onlyLocked = await client.newSession({ cwd: t.cwd, mcpServers: [locked] });
		const output = await catalog(onlyLocked.sessionId, "resources");
		t.check(!output.includes("No resources available"), "唯一服务器失败不可报告成成功的空清单", output);
		await client.closeSession({ sessionId: onlyLocked.sessionId });
	}),
];
