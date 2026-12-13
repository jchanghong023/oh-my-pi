import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadTrustedSessionExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/session-discovery";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createSessionCommands } from "@oh-my-pi/pi-coding-agent/sdk-commands";
import { loadSessionExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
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

const piTools = ["read", "bash", "edit", "write", "task", "wait"];

test("rejects a bare --tools at the CLI entry before opening a --pi session", async () => {
	const cli = path.join(import.meta.dir, "../src/cli.ts");
	const child = Bun.spawn([process.execPath, cli, "--pi", "--cwd", "must-not-open", "-p", "inspect logs", "--tools"], {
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
	expect(stderr).toContain("Drop one of --pi, --no-tools, --tools");
});

test("--pi binds the trusted file's command and hook without admitting its tool", async () => {
	await using kit = new LeanSessionKit("cli-pi-trusted-");
	const extension = kit.dir.join("trusted.ts");
	const marker = kit.dir.join("hook-ran");
	await Bun.write(
		extension,
		`
export default api => {
	api.registerCommand("trusted-probe", { handler: async () => {} });
	api.on("session_start", async () => { await Bun.write(${JSON.stringify(marker)}, "yes"); });
	api.registerTool({
		name: "extra_trusted_tool", label: "Trusted probe", description: "Trusted probe",
		parameters: api.arktype({}), execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
};`,
	);
	expect(() => parseArgs(["--no-tools", "--trusted-extension", extension])).toThrow(CliUsageError);
	const settings = Settings.isolated();
	const resolved = await options(settings, "--pi", "--trusted-extension", extension);
	const eventBus = new EventBus();
	const preloadedExtensions = await loadTrustedSessionExtensions(resolved, kit.dir.path(), eventBus);
	expect(preloadedExtensions.errors).toEqual([]);
	const session = await kit.start({ ...resolved, settings, eventBus, preloadedExtensions, bindProcessState: false });
	expect(session.extensionRunner?.getCommand("trusted-probe")).toBeDefined();
	await session.extensionRunner?.emit({ type: "session_start" });
	expect(await Bun.file(marker).text()).toBe("yes");
	expect(session.getEnabledToolNames()).toEqual(piTools);
	expect(session.getAllToolNames()).not.toContain("extra_trusted_tool");
});

test("--pi discovers configured package skills and rules without loading the configured extension module", async () => {
	await using kit = new LeanSessionKit("cli-pi-package-");
	const cwd = kit.dir.join("project");
	const root = kit.dir.join("project", "local-package");
	const module = kit.dir.join("project", "local-package", "index.ts");
	const hook = kit.dir.join("project", "explicit-hook.ts");
	const skill = kit.dir.join("project", "local-package", "skills", "package-probe", "SKILL.md");
	const rule = "PACKAGE_RULE_PROBE";
	await Promise.all([
		Bun.write(module, `export default api => api.registerCommand("package-probe", { handler: async () => {} });`),
		Bun.write(hook, `export default api => api.registerCommand("explicit-probe", { handler: async () => {} });`),
		Bun.write(skill, "---\nname: package-probe\ndescription: Package fixture\n---\nInspect the package.\n"),
		Bun.write(
			kit.dir.join("project", "local-package", "rules", "probe.md"),
			`---\nalwaysApply: true\n---\n${rule}\n`,
		),
	]);
	const agentDir = getAgentDir();
	const home = spyOn(os, "homedir").mockReturnValue(kit.dir.path());
	setAgentDir(kit.dir.path());
	try {
		for (const pi of [false, true]) {
			const settings = Settings.isolated({ extensions: [root], "skills.includeSkills": ["package-probe"] });
			const resolved = await options(settings, ...(pi ? ["--pi", "--hook", hook] : ["--hook", hook]));
			const eventBus = new EventBus();
			const preloadedExtensions = await loadSessionExtensions(resolved, cwd, settings, eventBus);
			const session = await kit.start({
				disableExtensionDiscovery: false,
				...resolved,
				cwd,
				settings,
				eventBus,
				skills: undefined,
				preloadedExtensions,
				bindProcessState: false,
			});
			const commands = await createSessionCommands(session);
			expect((await commands.complete("/skill:package")).map(item => item.value.trim())).toEqual([
				"/skill:package-probe",
			]);
			expect(session.skills.find(item => item.name === "package-probe")?.filePath).toBe(skill);
			expect(session.systemPrompt.join("\n")).toContain(rule);
			expect(session.extensionRunner?.getCommand("explicit-probe")).toBeDefined();
			expect(session.extensionRunner?.getCommand("package-probe") !== undefined).toBe(!pi);
			if (pi) {
				expect(session.getEnabledToolNames()).toEqual(piTools);
				await session.refreshProjectScope();
				expect(session.extensionRunner?.getCommand("package-probe")).toBeUndefined();
				expect(session.extensionRunner?.getCommand("explicit-probe")).toBeDefined();
			}
		}
	} finally {
		try {
			await kit.disposeSessions();
		} finally {
			closeExtensionParseCacheForTests();
			home.mockRestore();
			setAgentDir(agentDir);
		}
	}
});

test("buildSessionOptions rejects trusted extension directories", async () => {
	await expect(options(Settings.isolated(), "--trusted-extension", tempDir.path())).rejects.toThrow(
		/module file, not a directory/,
	);
});
