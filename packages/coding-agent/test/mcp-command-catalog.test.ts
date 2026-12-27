import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { MCPConfigFile } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { PROMPT_NAME, RESOURCE_URI } from "./fixtures/delayed-catalog-mcp";
import { acpRuntime, freshAuthStorage, useMcpTestEnv, writeMcpConfig } from "./helpers/halve-mcp-command";

const fixture = path.join(import.meta.dir, "fixtures", "delayed-catalog-mcp.ts");

describe("ACP /mcp catalog listings", () => {
	const env = useMcpTestEnv();

	test("preserves successful listings and reports named authorization failures rather than empty results", async () => {
		using denied = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json(
					{ access_token: "not-for-the-command-output" },
					{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
				),
		});
		const cwd = env.projectDir;
		const file = getMCPConfigPath("project", cwd);
		const unavailable: NonNullable<MCPConfigFile["mcpServers"]> = {
			locked: { type: "http", url: new URL("/mcp", denied.url).href },
		};
		await writeMcpConfig(file, {
			mcpServers: { available: { type: "stdio", command: process.execPath, args: [fixture] }, ...unavailable },
		});
		const acp = acpRuntime({ cwd, authStorage: freshAuthStorage() });
		for (const [verb, item] of [
			["resources", RESOURCE_URI],
			["prompts", PROMPT_NAME],
		] as const) {
			expect(await acp.run(verb)).toEqual({ consumed: true, failed: true });
			const output = acp.outputs.pop();
			expect(output).toContain(`available/${item}`);
			expect(output).toMatch(/locked:.*401/);
			expect(output).toContain("/mcp reauth locked");
			expect(output).not.toContain("not-for-the-command-output");
		}

		await writeMcpConfig(file, { mcpServers: unavailable });
		expect(await acp.run("resources")).toEqual({ consumed: true, failed: true });
		const output = acp.outputs.pop();
		expect(output).toMatch(/locked:.*401/);
		expect(output).not.toContain("No resources available");
	});
});
