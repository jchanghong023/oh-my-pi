import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CustomTool, createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import piPrompt from "../src/prompts/system/pi.md" with { type: "text" };
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// `--no-tools` must give the model exactly the `--tools` names. It used to clear
// only the built-in list, so auto-learn, memory, Auto-QA, MCP, extension and
// custom tools still reached the model and `-p --no-tools` runs wrote managed
// skills and long-term memories into the real profile.

function fixtureTool(name: string, extra: Partial<CustomTool> = {}): CustomTool {
	return {
		name,
		label: name,
		description: `Fixture tool ${name}.`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
		...extra,
	};
}

const extensionTool: ExtensionFactory = pi => {
	pi.registerTool({
		name: "ext_tool",
		label: "ext_tool",
		description: "Extension fixture tool.",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "ext_tool" }] }),
	});
};

describe("--no-tools", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-no-tools-");
		authStorage = createInMemoryAuthStorage();
	});
	afterAll(async () => {
		await session?.dispose();
		authStorage.close();
		await tempDir.remove();
	});

	it("enables only the named built-ins despite auto-learn, memory, Auto-QA, MCP, extension and custom tools", async () => {
		// Auto-learn plus mnemopi is the profile that widened the list with
		// manage_skill, learn, recall, retain, reflect and memory_edit.
		const settings = Settings.isolated({
			"autolearn.enabled": true,
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"dev.autoqa": true,
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const args = parseArgs(["--no-tools", "--tools", "read"]);
		const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);
		({ session } = await createAgentSession({
			...options,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			extensions: [extensionTool],
			customTools: [fixtureTool("sdk_tool")],
			mcpTools: [fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" })],
		}));

		expect(session.getEnabledToolNames()).toEqual(["read"]);
		const prompt = session.systemPrompt.join("\n");
		for (const absent of ["manage_skill", "long-term memory", "report_issue"]) expect(prompt).not.toContain(absent);
	});

	it("rejects explicit extensions, which a --no-tools session would not load", () => {
		expect(() => parseArgs(["--no-tools", "-e", "./ext.ts"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--no-tools", "--hook", "./hook.ts"])).toThrow(CliUsageError);
	});

	it("--pi keeps context files, rules, skills and APPEND_SYSTEM.md like a normal launch", async () => {
		const piDir = await TempDir.create("cli-pi-");
		const originalProjectDir = process.cwd();
		try {
			await fs.mkdir(piDir.join(".omp"), { recursive: true });
			await fs.writeFile(piDir.join("AGENTS.md"), "# Project instructions\n");
			await fs.writeFile(piDir.join(".omp", "APPEND_SYSTEM.md"), "appended text\n");
			setProjectDir(piDir.path());
			const settings = Settings.isolated({});
			const modelRegistry = new ModelRegistry(authStorage, piDir.join("models.yml"));
			const warn = () => {};

			const piOptions = await buildSessionOptions(
				parseArgs(["--pi", "--cwd", piDir.path()]),
				[],
				undefined,
				modelRegistry,
				settings,
				warn,
			);
			expect(piOptions.customSystemPrompt).toBe(piPrompt.trim());
			expect(piOptions.systemPrompt).toBeUndefined();
			expect(piOptions.appendSystemPrompt).toContain("appended text");
			expect(piOptions.toolNames).toEqual(["read", "bash", "edit", "write", "task", "wait"]);
			expect(piOptions.restrictToolNames).toBe(true);

			// Control: the same launch without --pi uses the same prompt inputs.
			const plain = await buildSessionOptions(
				parseArgs(["--cwd", piDir.path()]),
				[],
				undefined,
				modelRegistry,
				settings,
				warn,
			);
			expect(plain.appendSystemPrompt).toBe(piOptions.appendSystemPrompt);
			expect(plain.customSystemPrompt).toBeUndefined();
		} finally {
			setProjectDir(originalProjectDir);
			await piDir.remove();
		}
	});
});
