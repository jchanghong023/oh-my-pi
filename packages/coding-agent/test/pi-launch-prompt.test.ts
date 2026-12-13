import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { applyExtensionFlags } from "@oh-my-pi/pi-coding-agent/cli/extension-flags";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { aggregateExtensionFlags } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/flags";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { loadSessionExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { appendOfflineSystemNotice } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import developerTestAgentMd from "../src/prompts/agents/developer-test-agent.md" with { type: "text" };
import offlineNoticeFull from "../src/prompts/system/offline-notice.md" with { type: "text" };
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("--pi launch prompt", () => {
	it.each([
		{ name: "short base prompt with delegation", systemPrompt: undefined },
		{ name: "explicit system prompt", systemPrompt: "Use this user-provided prompt." },
	])("uses the $name and keeps all six root tools", async ({ systemPrompt }) => {
		const tempDir = await TempDir.create("pi-launch-prompt-");
		const authStorage = createInMemoryAuthStorage();
		try {
			const options = await buildSessionOptions(
				parseArgs(["--pi", "--cwd", tempDir.path(), ...(systemPrompt ? ["--system-prompt", systemPrompt] : [])]),
				[],
				undefined,
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated({}),
				() => {},
			);
			if (systemPrompt === undefined) {
				expect(options.customSystemPrompt).toContain("You are a coding assistant in OMP.");
				expect(options.customSystemPrompt).toContain("`task`: delegate independent work to a subagent.");
				expect(options.customSystemPrompt).toContain("`wait`: wait for background results.");
			} else {
				expect(options.customSystemPrompt).toBe(systemPrompt);
			}
			expect(options.systemPrompt).toBeUndefined();
			expect(options.toolNames).toEqual(["read", "bash", "edit", "write", "task", "wait"]);
			expect(options.restrictToolNames).toBe(true);
		} finally {
			authStorage.close();
			await tempDir.remove();
		}
	});

	it("keeps the developer-test agent's file discovery on the four-tool pi surface", () => {
		// A --pi subagent without declared tools gets read, bash, edit and write only.
		expect(developerTestAgentMd).toContain("Use **bash** to search the project root for `DTAgent.md`");
		expect(developerTestAgentMd).not.toContain("Use **glob**");
	});

	it.each([
		{ flag: "--extension", preload: true },
		{ flag: "-e", preload: false },
	])(
		"runs explicit $flag and --hook factories (preload: $preload) without expanding the tool list",
		async ({ flag, preload }) => {
			await using kit = new LeanSessionKit("pi-launch-extensions-");
			const cwd = kit.dir.path();
			const extensionPath = kit.dir.join("explicit.ts");
			const hookPath = kit.dir.join("hook.ts");
			const configuredPath = kit.dir.join("configured.ts");
			const ambientPath = kit.dir.join(".omp", "extensions", "ambient.ts");
			const flagLog = kit.dir.join("flag.log");
			const hookLog = kit.dir.join("hook.log");
			const implicitLog = kit.dir.join("implicit.log");
			const implicit = `
			import { writeFileSync } from "node:fs";
			writeFileSync(${JSON.stringify(implicitLog)}, "unexpected");
			export default function () {}
			`;
			await fs.mkdir(kit.dir.join(".omp", "extensions"), { recursive: true });
			await Promise.all([
				fs.writeFile(ambientPath, implicit),
				fs.writeFile(configuredPath, implicit),
				fs.writeFile(
					extensionPath,
					`
				import { writeFileSync } from "node:fs";
				export default function (pi) {
					pi.registerFlag("pi-fixture", { type: "string" });
					pi.registerTool({
						name: "pi_fixture_tool",
						label: "Fixture tool",
						description: "A tool that --pi must not expose.",
						parameters: pi.typebox.Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
					pi.on("session_start", () => {
						writeFileSync(${JSON.stringify(flagLog)}, String(pi.getFlag("pi-fixture")));
					});
				}
				`,
				),
				fs.writeFile(
					hookPath,
					`
				import { writeFileSync } from "node:fs";
				export default function (pi) {
					pi.on("session_start", () => writeFileSync(${JSON.stringify(hookLog)}, "ran"));
				}
				`,
				),
			]);

			const rawArgs = ["--pi", "--cwd", cwd, flag, extensionPath, "--hook", hookPath, "--pi-fixture", "flag-value"];
			const settings = Settings.isolated({ extensions: [configuredPath] });
			const options = await buildSessionOptions(parseArgs(rawArgs), [], undefined, kit.modelRegistry, settings);
			const eventBus = new EventBus();
			const preloadedExtensions = preload
				? await loadSessionExtensions(options, cwd, settings, eventBus)
				: undefined;
			if (preloadedExtensions) {
				expect(preloadedExtensions.errors).toEqual([]);
				const reparsed = applyExtensionFlags(
					{
						getFlags: () => aggregateExtensionFlags(preloadedExtensions.extensions),
						setFlagValue: (name, value) => preloadedExtensions.runtime.flagValues.set(name, value),
					},
					rawArgs,
				);
				expect(reparsed?.messages).toEqual([]);
			}
			const session = await kit.start({ ...options, settings, eventBus, preloadedExtensions, rules: [] });
			const runner = session.extensionRunner!;
			if (!preload) {
				// ACP creates the session before re-parsing the extension flags.
				expect(applyExtensionFlags(runner, rawArgs)?.messages).toEqual([]);
			}

			await runner.emit({ type: "session_start" });
			expect(await fs.readFile(flagLog, "utf8")).toBe("flag-value");
			expect(await fs.readFile(hookLog, "utf8")).toBe("ran");
			expect(await Bun.file(implicitLog).exists()).toBe(false);
			expect(session.getAllToolNames()).not.toContain("pi_fixture_tool");
			expect(session.getEnabledToolNames().sort()).toEqual(["bash", "edit", "read", "task", "wait", "write"]);
		},
	);

	it("keeps the full notice for ordinary OMP_OFFLINE sessions", () => {
		const previousOffline = process.env.OMP_OFFLINE;
		const previousShell = process.env.SHELL;
		try {
			process.env.OMP_OFFLINE = "1";
			process.env.SHELL = "/bin/csh";
			const full = prompt
				.render(offlineNoticeFull, {
					linux: process.platform === "linux",
					csh: true,
				})
				.trim();
			expect(appendOfflineSystemNotice(["base"])).toEqual(["base", full]);

			delete process.env.OMP_OFFLINE;
			expect(appendOfflineSystemNotice(["base"])).toEqual(["base"]);
		} finally {
			if (previousOffline === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = previousOffline;
			if (previousShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = previousShell;
		}
	});
});
