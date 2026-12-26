import { expect, test } from "bun:test";
import * as path from "node:path";
import {
	AGENT_PLUGIN_MANIFEST_SCHEMA,
	AGENT_PLUGIN_MCP_SCHEMA,
} from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import type { ExtensionKind } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { getPluginsDir } from "@oh-my-pi/pi-utils";
import { skillMd, useTempHome, writeFiles, writeRegistry } from "../helpers/tcodingagen30-discovery-plugins";

const ctx = useTempHome("pi-package-isolation-");

test("PI inventories skills and rules but not commands, hooks, or tool surfaces from installed packages", async () => {
	const cwd = path.join(ctx.home, "project");
	const pluginsDir = getPluginsDir(ctx.home);
	const npmPackage = path.join(pluginsDir, "node_modules", "pi-npm-probe");
	const marketplacePackage = path.join(ctx.home, "marketplace-package");
	await Promise.all([
		Bun.write(path.join(cwd, "AGENTS.md"), "Project context"),
		Bun.write(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ name: "omp-plugins", dependencies: { "pi-npm-probe": "1.0.0" } }),
		),
		writeFiles(npmPackage, {
			"package.json": JSON.stringify({ name: "pi-npm-probe", version: "1.0.0", omp: {} }),
			"skills/pi-npm-skill/SKILL.md": skillMd("name: pi-npm-skill\ndescription: An npm package skill"),
			"rules/pi-npm-rule.md": "An npm package rule",
			"commands/pi-npm-command.md": "An npm package command",
			"hooks/pre/read.sh": "#!/bin/sh\nexit 0\n",
			"prompts/pi-npm-prompt.md": "An npm package prompt",
			"tools/pi-npm-tool.ts": "export default function tool() {}",
			".mcp.json": JSON.stringify({ mcpServers: { "pi-npm-server": { url: "https://npm.example.invalid" } } }),
		}),
		writeFiles(marketplacePackage, {
			"plugin.json": JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "pi-market-probe" }),
			"skills/pi-market-skill/SKILL.md": skillMd("name: pi-market-skill\ndescription: A marketplace skill"),
			"rules/pi-market-rule.md": "A marketplace rule",
			"commands/pi-market-command.md": "A marketplace command",
			"hooks/pre/read.sh": "#!/bin/sh\nexit 0\n",
			"mcp.json": JSON.stringify({
				$schema: AGENT_PLUGIN_MCP_SCHEMA,
				mcpServers: { server: { type: "streamable-http", url: "https://market.example.invalid" } },
			}),
		}),
		writeRegistry(ctx.home, { "pi-market-probe@market": marketplacePackage }),
	]);

	const ordinary = await loadAllExtensions(cwd, []);
	const pi = await loadAllExtensions(cwd, [], { mode: "pi", explicit: [], configured: [], configuredLevel: "user" });
	for (const [root, expectedKinds] of [
		[npmPackage, ["hook", "mcp", "prompt", "rule", "skill", "slash-command", "tool"]],
		[marketplacePackage, ["hook", "mcp", "rule", "skill", "slash-command"]],
	] satisfies [string, ExtensionKind[]][]) {
		expect(
			ordinary
				.filter(row => row.path.startsWith(root + path.sep))
				.map(row => row.kind)
				.sort(),
		).toEqual(expectedKinds);
		expect(
			pi
				.filter(row => row.path.startsWith(root + path.sep))
				.map(row => row.kind)
				.sort(),
		).toEqual(["rule", "skill"]);
	}
});
