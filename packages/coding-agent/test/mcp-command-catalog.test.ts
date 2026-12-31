import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { MCPConfigFile } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { PROMPT_NAME, RESOURCE_URI } from "./fixtures/delayed-catalog-mcp";
import { acpRuntime, freshAuthStorage, useMcpTestEnv, writeMcpConfig } from "./helpers/halve-mcp-command";
import { restoreEnvValue } from "./helpers/settings-test-state";

const fixture = path.join(import.meta.dir, "fixtures", "delayed-catalog-mcp.ts");

describe("ACP /mcp catalog listings", () => {
	const env = useMcpTestEnv();
	let previousOffline: string | undefined;

	beforeEach(() => {
		previousOffline = process.env.OMP_OFFLINE;
		restoreEnvValue("OMP_OFFLINE", undefined);
	});

	afterEach(() => restoreEnvValue("OMP_OFFLINE", previousOffline));

	test("keeps healthy entries across malformed scopes and reports invalid servers without rewriting either file", async () => {
		const cwd = env.projectDir;
		const user = getMCPConfigPath("user", cwd);
		const project = getMCPConfigPath("project", cwd);
		const broken = '{"secret":"not-for-output",';
		const mixed = JSON.stringify({
			mcpServers: { invalid: null, available: { type: "stdio", command: process.execPath, args: [fixture] } },
		});
		await Bun.write(user, broken);
		await Bun.write(project, mixed);
		const acp = acpRuntime({ cwd, authStorage: freshAuthStorage() });
		for (const [verb, item] of [
			["list", "available | stdio | enabled"],
			["resources", `available/${RESOURCE_URI}`],
			["prompts", `available/${PROMPT_NAME}`],
		] as const) {
			expect(await acp.run(verb)).toEqual({ consumed: true, failed: true });
			const output = acp.outputs.pop();
			expect(output).toContain(item);
			expect(output).toContain("user MCP config");
			expect(output).toMatch(/invalid:.*project MCP config/);
			expect(output).not.toContain("not-for-output");
		}
		expect(await acp.run("disable available")).toEqual({ consumed: true, failed: true });
		expect(await Bun.file(user).text()).toBe(broken);
		expect(await Bun.file(project).text()).toBe(mixed);
	});

	test("a malformed writable knowledge override blocks fallback without hiding a healthy catalog", async () => {
		restoreEnvValue("OMP_OFFLINE", "1");
		const cwd = env.projectDir;
		await Bun.write(
			getMCPConfigPath("project", cwd),
			JSON.stringify({
				mcpServers: { knowledge: null, available: { type: "stdio", command: process.execPath, args: [fixture] } },
			}),
		);
		const acp = acpRuntime({ cwd, authStorage: freshAuthStorage() });
		expect(await acp.run("list")).toEqual({ consumed: true, failed: true });
		const list = acp.outputs.pop();
		expect(list).toContain("knowledge: invalid server entry");
		expect(list).not.toContain("knowledge | http");
		expect(await acp.run("prompts")).toEqual({ consumed: true, failed: true });
		const output = acp.outputs.pop();
		expect(output).toContain(`available/${PROMPT_NAME}`);
		expect(output).toContain("knowledge: invalid server entry");
	});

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
