import { expect, test } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	AGENT_PLUGIN_MANIFEST_SCHEMA,
	AGENT_PLUGIN_MCP_SCHEMA,
} from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import { shellMounts, shellProcessCommand } from "@oh-my-pi/pi-coding-agent/exec/shell-process";
import type { ExtensionKind } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { getSkillSlashCommandName } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getPluginsDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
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

test("PI keeps native rules and review commands without loading extension rules or custom commands", async () => {
	await using kit = new LeanSessionKit("pi-no-extension-rules-", { keys: ["openai"] });
	const cwd = kit.dir.join("project");
	const configured = kit.dir.join("configured");
	const installed = path.join(getPluginsDir(ctx.home), "node_modules", "installed-probe");
	const rule = (name: string) => `---\nalwaysApply: true\n---\n${name}\n`;
	await Promise.all([
		Bun.write(path.join(cwd, ".omp/rules/native.md"), rule("NATIVE_RULE_CANARY")),
		Bun.write(
			path.join(cwd, ".omp/commands/review/index.js"),
			"export default () => ({ name: 'review', description: 'Override', execute() {} });",
		),
		Bun.write(path.join(configured, "rules/configured.md"), rule("CONFIGURED_RULE_CANARY")),
		Bun.write(
			path.join(getPluginsDir(ctx.home), "package.json"),
			JSON.stringify({ dependencies: { "installed-probe": "1.0.0" } }),
		),
		Bun.write(path.join(installed, "package.json"), JSON.stringify({ name: "installed-probe", omp: {} })),
		Bun.write(path.join(installed, "rules/installed.md"), rule("INSTALLED_RULE_CANARY")),
	]);

	const session = await kit.start({
		cwd,
		settings: Settings.isolated({ extensions: [configured] }),
		piMode: true,
		restrictToolNames: true,
		disableExtensionDiscovery: true,
	});
	const mock = createMockModel({ handler: { content: ["Done"] } });
	session.agent.streamFn = mock.stream;
	await session.prompt("Before reload");
	await session.reloadSources(true);
	await session.prompt("/annotate");
	await session.prompt("/review check only src/example.ts");
	expect(mock.calls).toHaveLength(2);
	expect(JSON.stringify(mock.calls[1]?.context.messages.at(-1))).toContain("Focus: check only src/example.ts");
	for (const { context } of mock.calls) {
		const prompt = context.systemPrompt?.join("\n");
		expect(prompt).toContain("NATIVE_RULE_CANARY");
		expect(prompt).not.toContain("CONFIGURED_RULE_CANARY");
		expect(prompt).not.toContain("INSTALLED_RULE_CANARY");
	}
});

test("PI selection authorizes reads only from the selected skill source", async () => {
	await using kit = new LeanSessionKit("pi-skill-source-", { keys: ["openai"] });
	const name = "move-probe";
	const url = `skill://${name}`;
	const first = kit.dir.join("first");
	const next = kit.dir.join("next");
	for (const [cwd, body] of [
		[first, "FIRST_SKILL_BODY"],
		[next, "NEXT_SKILL_BODY"],
	]) {
		await Bun.write(path.join(cwd, ".omp", "skills", name, "SKILL.md"), skillMd(`description: ${name}`, body));
	}
	const session = await kit.start({ cwd: first, piMode: true, skills: undefined });
	session.agent.streamFn = createMockModel({ handler: { content: ["Done"] } }).stream;
	const reader = session.getToolByName("read")!;
	const select = () =>
		submitCliPrompt(
			{ session, skillCommands: new Map(session.skills.map(skill => [getSkillSlashCommandName(skill), skill])) },
			`/skill:${name}`,
		);

	// The same mount script is given to Bash's detached worker and PTY lanes.
	const toolSession: ToolSession = {
		cwd: first,
		hasUI: false,
		piMode: true,
		settings: session.settings,
		getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getAgentSession: () => session,
	};
	const shellRead = async (lane: string) => {
		const source = kit.dir.join(`${lane}.bash`);
		await Bun.write(source, await shellMounts({ session: toolSession, skills: session.skills }, "exec"));
		const { application, args } = shellProcessCommand({ source, command: `cat ${url}` });
		const child = Bun.spawn([application, ...args], { stdout: "pipe", stderr: "ignore" });
		return [await child.exited, await new Response(child.stdout).text()];
	};

	await expect(reader.execute("unselected", { path: url })).rejects.toThrow(`/skill:${name}`);
	expect((await shellRead("unselected"))[0]).not.toBe(0);
	await select();
	expect(JSON.stringify((await reader.execute("selected", { path: url })).content)).toContain("FIRST_SKILL_BODY");
	expect((await shellRead("selected"))[1]).toContain("FIRST_SKILL_BODY");

	session.sessionManager.setCwdWithoutRelocation(next);
	await session.refreshSkills();
	await expect(reader.execute("moved", { path: url })).rejects.toThrow(`/skill:${name}`);
	expect((await shellRead("moved"))[0]).not.toBe(0);
	await select();
	expect(JSON.stringify((await reader.execute("reselected", { path: url })).content)).toContain("NEXT_SKILL_BODY");
	expect((await shellRead("reselected"))[1]).toContain("NEXT_SKILL_BODY");
});
