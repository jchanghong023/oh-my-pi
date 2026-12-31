import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
import { TempDir } from "@oh-my-pi/pi-utils";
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

	it.each(["--extension", "-e", "--trusted-extension", "--hook"])(
		"keeps the explicit --no-tools conflict with %s",
		flag => {
			for (const args of [
				["--no-tools", flag, import.meta.path],
				[flag, import.meta.path, "--no-tools"],
			]) {
				expect(() => parseArgs(args)).toThrow(CliUsageError);
			}
		},
	);

	it.each([
		{ todo: true, grep: false },
		{ todo: false, grep: true },
		{ todo: true, grep: true },
	])(
		"continues PI with todo=$todo and grep=$grep and no delegation, Eval or automatic Prewalk",
		async ({ todo, grep }) => {
			const cwd = tempDir.path();
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(cwd);
			sessionManager.appendMessage({ role: "user", content: "Earlier conversation", timestamp: 1 });
			const args = parseArgs(["-c", "--pi", "--cwd", cwd]);
			const settings = Settings.isolated({
				"task.maxRecursionDepth": 0,
				"todo.enabled": todo,
				"grep.enabled": grep,
				"eval.js": false,
				"eval.py": false,
				"prewalk.enabled": true,
				"prewalk.auto": "on",
			});
			const options = await buildSessionOptions(args, [], sessionManager, modelRegistry, settings);
			const { session: resumed } = await createAgentSession({
				...options,
				cwd,
				agentDir: cwd,
				modelRegistry,
				sessionManager,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				skills: [],
				contextFiles: [],
				rules: [],
			});
			try {
				const expected = ["read", "bash", "edit", "write", "wait"];
				if (todo) expected.push("todo");
				if (grep) expected.push("grep");
				expect(resumed.getEnabledToolNames()).toEqual(expected);
				expect(resumed.prewalkOwnsTodo).toBe(false);
			} finally {
				await resumed.dispose();
			}
		},
	);

	it("applies PI and bounded recovery independently to each continued launch", async () => {
		const cwd = tempDir.path();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const continued = SessionManager.inMemory(cwd);
		continued.appendMessage({ role: "user", content: "Earlier conversation", timestamp: 1 });
		for (const { argv, pi, maxContext } of [
			{ argv: ["--pi", "--max-context"], pi: true, maxContext: true },
			{ argv: [], pi: undefined, maxContext: undefined },
			{ argv: ["--pi"], pi: true, maxContext: undefined },
			{ argv: ["--max-context"], pi: undefined, maxContext: true },
		] as const) {
			const settings = Settings.isolated({});
			const options = await buildSessionOptions(
				parseArgs(["-c", "--cwd", cwd, ...argv]),
				[],
				continued,
				modelRegistry,
				settings,
				() => {},
			);
			expect(settings.maxContext).toBe(maxContext);
			expect(options.piMode).toBe(pi);
			if (pi) {
				expect(options.customSystemPrompt).toContain("You are a coding assistant in OMP.");
				expect(options.toolNames).toEqual([
					"read",
					"bash",
					"edit",
					"write",
					"task",
					"wait",
					"eval",
					"todo",
					"grep",
				]);
			} else {
				expect(options.customSystemPrompt).toBeUndefined();
				expect(options.toolNames).toBeUndefined();
			}
		}
	});
});
