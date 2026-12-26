import { describe, expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as mcpConfig from "@oh-my-pi/pi-coding-agent/mcp/config";
import * as mcpConfigWriter from "@oh-my-pi/pi-coding-agent/mcp/config-writer";
import { cfgMcpEnableProjectConfig } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import type { MCPConfigFile } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createSessionCommands } from "@oh-my-pi/pi-coding-agent/sdk-commands";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { PROMPT_NAME, RESOURCE_URI } from "./fixtures/delayed-catalog-mcp";
import { readMcpConfig, useMcpTestEnv, userConfigPath, writeMcpConfig } from "./helpers/halve-mcp-command";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const fixture = path.join(import.meta.dir, "fixtures", "delayed-catalog-mcp.ts");

describe("SDK MCP command management", () => {
	const env = useMcpTestEnv();

	test("lists and tests a discovered-only server, and disables its tools without a reload", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-mcp-discovered-");
		const cwd = env.projectDir;
		const name = "sdk_discovered";
		await Bun.write(
			path.join(cwd, "opencode.json"),
			JSON.stringify({ mcp: { [name]: { type: "local", command: [process.execPath, fixture] } } }),
		);
		await Bun.write(
			path.join(cwd, ".codex", "config.toml"),
			'[mcp_servers.node_repl]\ncommand = "/nonexistent/cua_node/bin/node_repl"\n',
		);
		const { session, mcpManager } = await kit.create({
			cwd,
			enableMCP: true,
			settings: Settings.isolated({
				"mcp.allowedServers": [name, "node_repl"],
				"mcp.shared": false,
				"mcp.startupTimeoutMs": 0,
			}),
		});
		const commands = await createSessionCommands(session);
		const tool = `mcp__${name}_catalog_ping`;
		expect(session.getAllToolNames()).toContain(tool);
		expect((await commands.submit("/mcp list")).output.join("\n")).toMatch(/sdk_discovered.*enabled/);
		const completions = await commands.complete("/mcp test sdk_dis");
		expect(completions.map(item => item.label)).toEqual([name]);
		const tested = await commands.submit(completions[0]!.value);
		expect(tested.failed).toBeUndefined();
		expect(tested.output.join("\n")).toContain("catalog_ping");
		expect((await commands.submit("/mcp resources")).output.join("\n")).not.toContain(RESOURCE_URI);
		expect((await commands.submit(`/mcp reauth ${name}`)).output.join("\n")).toContain("not found");
		const explicitManager = await createSessionCommands(session, { mcpManager });
		expect((await explicitManager.submit(`/mcp reauth ${name}`)).output.join("\n")).toContain(
			"stdio servers manage their own credentials",
		);

		expect(mcpManager!.getBuiltinDrops().has("node_repl")).toBe(true);
		expect(await commands.complete("/mcp disable node_")).toEqual([]);
		expect((await commands.submit("/mcp disable node_repl")).failed).toBe(true);
		const disableCompletions = await commands.complete("/mcp disable sdk_dis");
		expect(disableCompletions.map(item => item.label)).toEqual([name]);
		const disabled = await commands.submit(disableCompletions[0]!.value);
		expect(disabled.failed).toBeUndefined();
		expect((await readMcpConfig(userConfigPath(cwd))).disabledServers).toContain(name);
		expect(session.getAllToolNames()).not.toContain(tool);
		expect(await commands.complete("/mcp test sdk_dis")).toEqual([]);
	});

	test("does not probe or disable foreign managers, or launch a server outside the session allowlist", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-mcp-owner-");
		const cwd = path.join(env.projectDir, "owner");
		const name = "foreign_server";
		await Bun.write(
			path.join(cwd, "opencode.json"),
			JSON.stringify({ mcp: { [name]: { type: "local", command: [process.execPath, fixture] } } }),
		);
		const owner = await kit.create({
			cwd,
			enableMCP: true,
			settings: Settings.isolated({ "mcp.allowedServers": [name], "mcp.startupTimeoutMs": 0, "mcp.shared": false }),
		});
		const otherCwd = path.join(env.projectDir, "other");
		const marker = path.join(otherCwd, "outside-allowlist");
		await writeMcpConfig(getMCPConfigPath("project", otherCwd), {
			mcpServers: {
				blocked: {
					type: "stdio",
					command: process.execPath,
					args: ["-e", "await Bun.write(process.argv[1], 'started')", marker],
				},
			},
		});
		for (const borrowed of [true, false]) {
			const other = await kit.create({
				cwd: otherCwd,
				enableMCP: true,
				mcpManager: borrowed ? owner.mcpManager : undefined,
				mcpServers: borrowed ? ["absent"] : undefined,
				settings: Settings.isolated({ "mcp.allowedServers": ["absent", name], "mcp.startupTimeoutMs": 0 }),
			});
			const commands = await createSessionCommands(other.session, { mcpManager: owner.mcpManager });
			expect(await commands.complete("/mcp test ")).toEqual([]);
			expect((await commands.submit("/mcp list")).output.join("\n")).not.toContain(name);
			expect((await commands.submit(`/mcp test ${name}`)).failed).toBe(true);
			expect((await commands.submit(`/mcp disable ${name}`)).failed).toBe(true);
			expect((await commands.submit("/mcp test blocked")).failed).toBe(true);
			for (const verb of ["resources", "prompts"]) {
				const output = (await commands.submit(`/mcp ${verb}`)).output.join("\n");
				expect(output).not.toContain(name);
				expect(output).not.toContain("blocked");
			}
			expect(await Bun.file(marker).exists()).toBe(false);
			expect(owner.session.getAllToolNames()).toContain(`mcp__${name}_catalog_ping`);
			expect((await readMcpConfig(userConfigPath(otherCwd))).disabledServers ?? []).not.toContain(name);
		}
	});

	test.each(["reload", "project toggle"] as const)(
		"does not let an in-flight %s restore disabled tools",
		async mode => {
			await using kit = new LeanSessionKit("@pi-sdk-mcp-disable-discovery-");
			const cwd = env.projectDir;
			const name = "sdk_disabling";
			await writeMcpConfig(getMCPConfigPath("project", cwd), {
				mcpServers: { [name]: { type: "stdio", command: process.execPath, args: [fixture] } },
			});
			const snapshot = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const saved = Promise.withResolvers<void>();
			const load = mcpConfig.loadAllMCPConfigs;
			const setEnabled = mcpConfigWriter.setMcpServerEnabled;
			let pause = false;
			const loadSpy = spyOn(mcpConfig, "loadAllMCPConfigs").mockImplementation(async (cwd, options) => {
				const result = await load(cwd, options);
				if (pause) {
					snapshot.resolve();
					await resume.promise;
				}
				return result;
			});
			const configSpy = spyOn(mcpConfigWriter, "setMcpServerEnabled").mockImplementation(async options => {
				await setEnabled(options);
				saved.resolve();
			});
			try {
				const settings = Settings.isolated({
					"mcp.allowedServers": [name],
					"mcp.startupTimeoutMs": 0,
					"mcp.shared": false,
				});
				if (mode === "project toggle") cfgMcpEnableProjectConfig.set(settings, false);
				const { session, mcpManager } = await kit.create({ cwd, enableMCP: true, settings });
				const tool = `mcp__${name}_catalog_ping`;
				expect(session.getAllToolNames().includes(tool)).toBe(mode === "reload");
				const commands = await createSessionCommands(session);
				pause = true;
				const reload = mode === "reload" ? commands.submit("/mcp reload") : undefined;
				if (!reload) cfgMcpEnableProjectConfig.set(session.settings, true);
				const reconcile = reload ? undefined : mcpManager!.reconcileProjectConfig(true);
				await Promise.race([
					snapshot.promise,
					(reload ?? reconcile)!.then(() => {
						throw new Error("Reconfiguration completed before reading the old configuration");
					}),
				]);
				const disable = commands.submit(`/mcp disable ${name}`);
				await Promise.race([
					saved.promise,
					disable.then(result => {
						throw new Error(`Disable completed without saving: ${result.output.join("\n")}`);
					}),
				]);
				resume.resolve();
				if (reload) expect((await reload).failed).toBeUndefined();
				await reconcile;
				expect((await disable).failed).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain(tool);
			} finally {
				resume.resolve();
				loadSpy.mockRestore();
				configSpy.mockRestore();
			}
		},
	);

	test("preserves successful listings and reports named authorization failures rather than empty results", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-mcp-list-failed-");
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
		const commands = await createSessionCommands(await kit.start({ cwd }));
		for (const [verb, item] of [
			["resources", RESOURCE_URI],
			["prompts", PROMPT_NAME],
		]) {
			const result = await commands.submit(`/mcp ${verb}`);
			const output = result.output.join("\n");
			expect(result.failed).toBe(true);
			expect(output).toContain(`available/${item}`);
			expect(output).toMatch(/locked:.*401/);
			expect(output).toContain("/mcp reauth locked");
			expect(output).not.toContain("not-for-the-command-output");
		}

		await writeMcpConfig(file, { mcpServers: unavailable });
		const result = await commands.submit("/mcp resources");
		expect(result.failed).toBe(true);
		expect(result.output.join("\n")).toMatch(/locked:.*401/);
		expect(result.output.join("\n")).not.toContain("No resources available");
	});
});
