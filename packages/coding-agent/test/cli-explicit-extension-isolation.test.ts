import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { getSkillSlashCommandName } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { loadSessionExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, getProjectDir, setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

function options(settings: Settings, ...argv: string[]) {
	return buildSessionOptions(parseArgs(argv), [], SessionManager.inMemory(), modelRegistry, settings);
}

beforeAll(async () => {
	tempDir = await TempDir.create("cli-explicit-extension-isolation-");
	authStorage = createInMemoryAuthStorage();
	modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
});

afterAll(async () => {
	authStorage.close();
	await tempDir.remove();
});

test("buildSessionOptions retains explicit extensions and hooks under --no-extensions", async () => {
	const extensionPath = tempDir.join("extension-package");
	const hookPath = tempDir.join("hook.ts");
	const result = await options(
		Settings.isolated(),
		"--no-extensions",
		"--extension",
		extensionPath,
		"--hook",
		hookPath,
	);

	expect(result).toMatchObject({
		disableExtensionDiscovery: true,
		additionalExtensionPaths: [extensionPath, hookPath],
	});
});

test("trusted extension allowlists are canonical and cannot be expanded by retargeting a symlink", async () => {
	const trustedTarget = tempDir.join("trusted-target.ts");
	const replacementDir = tempDir.join("replacement");
	const trustedLink = tempDir.join("trusted.ts");
	await Bun.write(trustedTarget, "export default function () {}");
	await Bun.write(`${replacementDir}/ambient.ts`, "export default function () {}");
	await fs.symlink(trustedTarget, trustedLink);

	const settings = Settings.isolated();
	const resolved = await options(settings, "--trusted-extension", trustedLink);
	const canonical = await fs.realpath(trustedTarget);
	expect(resolved).toMatchObject({ disableExtensionDiscovery: true, additionalExtensionPaths: [canonical] });

	await fs.unlink(trustedLink);
	await fs.symlink(replacementDir, trustedLink);
	const result = await loadSessionExtensions(resolved, tempDir.path(), settings, new EventBus());

	expect(result.errors).toEqual([]);
	expect(result.extensions.map(extension => extension.resolvedPath)).toEqual([canonical]);
});

const piTools = ["read", "bash", "edit", "write", "task", "wait", "eval"];

test("rejects a trusted extension at the CLI entry before opening a --pi session", async () => {
	const cli = path.join(import.meta.dir, "../src/cli.ts");
	const extension = tempDir.join("must-not-load.ts");
	const marker = tempDir.join("trusted-loaded");
	await Bun.write(
		extension,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "loaded");
export default function () {}`,
	);
	const child = Bun.spawn([process.execPath, cli, "--pi", "-p", "inspect logs", "--trusted-extension", extension], {
		cwd: tempDir.path(),
		env: {
			...process.env,
			HOME: tempDir.path(),
			USERPROFILE: tempDir.path(),
			PI_CODING_AGENT_DIR: tempDir.join("agent"),
			PI_TEST_RUNTIME: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	expect(exit).toBe(2);
	expect(stderr).toContain("--pi");
	expect(stderr).toContain("--trusted-extension");
	expect(await Bun.file(marker).exists()).toBe(false);
});

test("--pi keeps package rules and manual skills without executing extensions or exposing skill bodies to the model", async () => {
	await using kit = new LeanSessionKit("cli-pi-package-", { keys: ["openai"] });
	const cwd = kit.dir.join("project");
	const root = kit.dir.join("project", "local-package");
	const module = kit.dir.join("project", "local-package", "index.ts");
	const hook = kit.dir.join("project", "explicit-hook.ts");
	const skill = kit.dir.join("project", "local-package", "skills", "package-probe", "SKILL.md");
	const explicitSkill = kit.dir.join("explicit-skill", "SKILL.md");
	const packageLoaded = kit.dir.join("package-module-loaded");
	const packageHook = path.join(root, "hooks", "pre", "read.sh");
	const projectHook = path.join(cwd, ".omp", "hooks", "pre", "edit.sh");
	const rule = "PACKAGE_RULE_PROBE";
	const projectContext = "PROJECT_CONTEXT_PROBE";
	const appendPrompt = "APPEND_PROMPT_PROBE";
	const skillDescription = "Package skill fixture";
	const skillBody = "Inspect the package (package-body-canary).";
	const explicitDescription = "Explicit skill fixture";
	const explicitBody = "Inspect the explicit skill (explicit-body-canary).";
	await Promise.all([
		Bun.write(kit.dir.join("project", "AGENTS.md"), projectContext),
		Bun.write(kit.dir.join("project", ".omp", "APPEND_SYSTEM.md"), appendPrompt),
		Bun.write(kit.dir.join("project", ".omp", "settings.json"), JSON.stringify({ extensions: [root] })),
		Bun.write(kit.dir.join("project", ".omp", "commands", "native-file-probe.md"), "Local command"),
		Bun.write(path.join(root, "commands", "package-file-probe.md"), "Extension package command"),
		Bun.write(packageHook, "#!/bin/sh\nexit 0\n"),
		Bun.write(projectHook, "#!/bin/sh\nexit 0\n"),
		Bun.write(
			module,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(packageLoaded)}, "loaded");
export default api => api.registerCommand("package-probe", { handler: async () => {} });`,
		),
		Bun.write(hook, `export default api => api.registerCommand("explicit-probe", { handler: async () => {} });`),
		Bun.write(skill, `---\nname: package-probe\ndescription: ${skillDescription}\n---\n${skillBody}\n`),
		Bun.write(path.join(path.dirname(skill), "guide.txt"), "package guide material"),
		Bun.write(
			explicitSkill,
			`---\nname: explicit-skill\ndescription: ${explicitDescription}\n---\n${explicitBody}\n`,
		),
		Bun.write(
			kit.dir.join("project", "local-package", "rules", "probe.md"),
			`---\nalwaysApply: true\n---\n${rule}\n`,
		),
	]);
	const agentDir = getAgentDir();
	const projectDir = getProjectDir();
	const home = spyOn(os, "homedir").mockReturnValue(kit.dir.path());
	setAgentDir(kit.dir.path());
	try {
		setProjectDir(cwd);
		for (const { pi, noExtensions } of [
			{ pi: true, noExtensions: true },
			{ pi: true, noExtensions: false },
			{ pi: false, noExtensions: false },
		]) {
			const settings = Settings.isolated({
				extensions: [root],
				"skills.enableSkillCommands": true,
				"ask.enabled": true,
				skillful: true,
			});
			const resolved = await options(
				settings,
				"--skill",
				explicitSkill,
				"--skills",
				"package-probe",
				...(pi ? ["--pi", ...(noExtensions ? ["--no-extensions"] : [])] : ["--hook", hook]),
			);
			const eventBus = new EventBus();
			const preloadedExtensions = await loadSessionExtensions(resolved, cwd, settings, eventBus);
			const session = await kit.start({
				disableExtensionDiscovery: false,
				...resolved,
				cwd,
				settings,
				eventBus,
				hasUI: true,
				contextFiles: undefined,
				skills: undefined,
				slashCommands: undefined,
				preloadedExtensions,
				bindProcessState: false,
			});
			expect(session.skills.map(getSkillSlashCommandName).includes("skill:package-probe")).toBe(!noExtensions);
			const names = session.slashCommands.map(command => command.name);
			expect(names).toContain("native-file-probe");
			expect(names.includes("package-file-probe")).toBe(!pi);
			const dashboard = await loadAllExtensions(cwd, [], session.effectiveExtensionRoots);
			for (const hookPath of [packageHook, projectHook]) {
				expect(dashboard.find(row => row.path === hookPath)?.state).toBe(pi ? undefined : "active");
			}
			const systemPrompt = session.systemPrompt.join("\n");
			for (const text of [projectContext, appendPrompt]) expect(systemPrompt).toContain(text);
			expect(systemPrompt.includes(rule)).toBe(!noExtensions);
			expect(session.extensionRunner?.getCommand("package-probe") !== undefined).toBe(!pi);
			expect(await Bun.file(packageLoaded).exists()).toBe(!pi);
			if (noExtensions) {
				await session.refreshProjectScope();
				expect(session.skills.map(getSkillSlashCommandName)).not.toContain("skill:package-probe");
				expect(session.systemPrompt.join("\n")).not.toContain(rule);
				continue;
			}
			if (!pi) {
				expect(systemPrompt).toContain(skillDescription);
				expect(session.extensionRunner?.getCommand("explicit-probe")).toBeDefined();
				expect(session.getEnabledToolNames()).toContain("ask");
				continue;
			}

			const mock = createMockModel({
				responses: [
					{
						content: [{ type: "toolCall", name: "read", arguments: { path: "skill://package-probe/guide.txt" } }],
					},
				],
				handler: { content: ["Done"] },
			});
			session.agent.streamFn = mock.stream;
			await session.prompt("Inspect this project.");
			const denied = mock.calls[1]?.context.messages.find(message => message.role === "toolResult");
			expect(denied).toMatchObject({ isError: true });
			expect(JSON.stringify(denied?.content)).toContain(
				"--pi: invoke /skill:package-probe before reading this skill.",
			);

			await session.refreshProjectScope();
			await session.reloadSources(true);
			expect(session.slashCommands.map(command => command.name)).not.toContain("package-file-probe");
			const skillCommands = new Map(session.skills.map(skill => [getSkillSlashCommandName(skill), skill]));
			expect(skillCommands.has("skill:package-probe")).toBe(true);
			expect(await Bun.file(packageLoaded).exists()).toBe(false);
			await session.prompt("Continue inspecting the project.");
			for (const { context } of mock.calls) {
				const request = JSON.stringify(context);
				for (const text of [skillDescription, skillBody, explicitDescription, explicitBody]) {
					expect(request).not.toContain(text);
				}
			}

			await submitCliPrompt({ session, skillCommands }, "/skill:package-probe");
			const manual = mock.calls.at(-1)!.context;
			expect(JSON.stringify(manual.messages)).toContain(skillBody);
			expect(JSON.stringify(manual)).not.toContain(explicitBody);
			const reader = session.getToolByName("read")!;
			const guide = await reader.execute("manual-guide", { path: "skill://package-probe/guide.txt" });
			expect(JSON.stringify(guide.content)).toContain("package guide material");
			await expect(reader.execute("unselected", { path: "skill://explicit-skill" })).rejects.toThrow(
				"/skill:explicit-skill",
			);
			expect(session.getEnabledToolNames()).toEqual(piTools);

			const replacement = path.join(cwd, ".omp", "skills", "package-probe", "SKILL.md");
			await Bun.write(replacement, "---\nname: package-probe\ndescription: Local replacement\n---\nLocal body\n");
			await Bun.write(path.join(path.dirname(replacement), "guide.txt"), "local guide material");
			try {
				await session.refreshSkills();
				const refreshed = new Map(session.skills.map(skill => [getSkillSlashCommandName(skill), skill]));
				expect(refreshed.get("skill:package-probe")?.filePath).toBe(replacement);
				for (const target of ["skill://package-probe", "skill://package-probe/guide.txt"]) {
					await expect(reader.execute("replaced", { path: target })).rejects.toThrow("/skill:package-probe");
				}
				await submitCliPrompt({ session, skillCommands: refreshed }, "/skill:package-probe");
				const reselected = await reader.execute("reselected-guide", { path: "skill://package-probe/guide.txt" });
				expect(JSON.stringify(reselected.content)).toContain("local guide material");
			} finally {
				await fs.rm(path.dirname(replacement), { recursive: true });
			}
		}
	} finally {
		try {
			await kit.disposeSessions();
		} finally {
			closeExtensionParseCacheForTests();
			home.mockRestore();
			setAgentDir(agentDir);
			setProjectDir(projectDir);
		}
	}
});

test("buildSessionOptions rejects trusted extension directories", async () => {
	await expect(options(Settings.isolated(), "--trusted-extension", tempDir.path())).rejects.toThrow(
		/module file, not a directory/,
	);
});
