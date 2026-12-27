import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	collectMcpServerNames,
	MCPCommandController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { VibeToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { createNoOpUIContext } from "../../src/extensibility/extensions/noop-ui-context";
import { initTheme } from "../../src/ui/theme/service";
import { manyToolName } from "../fixtures/many-tools-mcp";
import { readMcpConfig, useMcpTestEnv, writeMcpConfig } from "../helpers/halve-mcp-command";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { createModeTerminal } from "../helpers/mode-terminal";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { finishedVibeRun } from "../helpers/Ucodingagen20";

const BUSINESS_NOTES = "export-workflow.md";
const CATALOG = "Export reads only visible rows.";
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const read = (id: string, target: string) => call(id, "read", { path: target });

function result(session: AgentSession, id: string): ToolResultMessage {
	const message = session.messages.find(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
	);
	if (!message) throw new Error(`Missing tool result ${id}`);
	return message;
}

function text(message: ToolResultMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function prompt(session: AgentSession, user: string, ...content: MockContent[]): Promise<void> {
	const done = { content: ["End of turn."] };
	session.agent.streamFn = createMockModel({ responses: [{ content }], handler: done }).stream;
	expect(await session.prompt(user)).toBe(true);
}

async function openDocumentMode(
	kit: LeanSessionKit,
	cleanup: AsyncDisposableStack,
	cwd = kit.dir.path(),
	options?: Partial<CreateAgentSessionOptions>,
) {
	initTheme();
	const current = Settings.current;
	if (!current) cleanup.defer(resetSettingsForTest);
	await (current ?? Settings.init({ inMemory: true, cwd, agentDir: cwd }));
	cleanup.defer(() => VibeSessionRegistry.resetGlobalForTests());
	cleanup.defer(() => kit.disposeSessions());
	const { session, setToolUIContext } = await kit.create({
		cwd,
		hasUI: true,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "async.widgets": false }),
		toolNames: ["read"],
		...options,
	});
	const terminal = cleanup.adopt(createModeTerminal(), term => term.dispose());
	const mode = new InteractiveMode(session, "test", setToolUIContext, undefined, undefined, undefined, terminal.frame);
	cleanup.defer(() => mode.shell.stop());
	cleanup.defer(() => mode.stop());
	return { mode, session, setToolUIContext };
}

it("reads local business notes and saves requirements without host confirmation", async () => {
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const cwd = kit.dir.path();
	const { mode, session, setToolUIContext } = await openDocumentMode(kit, cleanup);
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");

	await Bun.write(path.join(cwd, BUSINESS_NOTES), `${CATALOG}\n`);
	const model = createMockModel({
		responses: [{ content: [read("business-notes", BUSINESS_NOTES)] }],
		handler: { content: ["End of turn."] },
	});
	session.agent.streamFn = model.stream;
	expect(await session.prompt("Investigate CSV export for operators.")).toBe(true);
	const notes = result(session, "business-notes");
	expect(notes.isError, text(notes)).toBe(false);
	expect(text(notes)).toContain(CATALOG);

	const modelContext = JSON.stringify(model.calls[0]?.context.messages);
	expect(modelContext).toContain("**Q2**");
	expect(modelContext).toContain("<建议答案>");
	expect(modelContext).toMatch(/无 Git 仓库[^。]*主工作目录/);

	const target = "docs/areq/IR-123/requirements.md";
	const canonicalTarget = path.join(await fs.realpath(cwd), target);
	const body = "# CSV export requirements\n运营人员 can export only their visible rows.\n";
	expect(await Bun.file(canonicalTarget).exists()).toBe(false);
	setToolUIContext(
		createNoOpUIContext(() => false),
		true,
	);
	await prompt(
		session,
		`Save that draft to ${target}.`,
		call("save-requirements", "write", { path: target, content: body }),
	);
	const saved = result(session, "save-requirements");
	expect(saved.isError, text(saved)).toBe(false);
	expect(saved.toolName).toBe("write");
	expect(text(saved)).toContain("Successfully wrote");
	expect(await fs.readFile(canonicalTarget, "utf8")).toBe(body);
	await expect(fs.access(path.join(cwd, "openspec"))).rejects.toHaveProperty("code", "ENOENT");
}, 15_000);

it("puts Requirements guidance before the initial input and once before a queued batch", async () => {
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const { mode, session } = await openDocumentMode(kit, cleanup);
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");
	session.setFollowUpMode("all", false);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const model = createMockModel({
		responses: [
			async () => {
				started.resolve();
				await release.promise;
				return { content: ["Next round."] };
			},
			{ content: ["Confirmed."] },
		],
	});
	session.agent.streamFn = model.stream;
	const first = session.prompt("The export should include only visible rows.");
	try {
		await started.promise;
		expect(await session.followUp("It should also show archived rows.", undefined, { reportAdmission: true })).toBe(
			true,
		);
		expect(await session.followUp("Sort by updated time.", undefined, { reportAdmission: true })).toBe(true);
	} finally {
		release.resolve();
		await first;
	}
	await session.waitForIdle();

	expect(model.calls).toHaveLength(2);
	const initial = JSON.stringify(model.calls[0]!.context.messages);
	expect(initial).toMatch(/\*\*Q2\*\*[\s\S]*The export should include only visible rows/);

	const queued = JSON.stringify(model.calls[1]!.context.messages);
	expect(queued).toMatch(/Next round\.[\s\S]*\*\*Q2\*\*[\s\S]*It should also show archived rows/);
	const marker = "把每个问题写成";
	expect(queued.split(marker)).toHaveLength(initial.split(marker).length + 1);
	for (const answer of ["It should also show archived rows.", "Sort by updated time."]) {
		expect(queued.split(answer)).toHaveLength(2);
	}
}, 10_000);

describe("PI Requirements knowledge bases", () => {
	const env = useMcpTestEnv();

	it("lists and disables built-in knowledge before a PI worker has connected", async () => {
		await using kit = new LeanSessionKit("pi-builtin-knowledge-");
		await using cleanup = new AsyncDisposableStack();
		const offline = process.env.OMP_OFFLINE;
		process.env.OMP_OFFLINE = "1";
		cleanup.defer(() => restoreEnvValue("OMP_OFFLINE", offline));
		const session = await kit.start({
			cwd: env.projectDir,
			agentDir: env.agentDir,
			bindProcessState: false,
			piMode: true,
			restrictToolNames: true,
			enableMCP: true,
		});
		const context = createInteractiveModeContext({ session, settings: session.settings });
		expect(await collectMcpServerNames(context)).toContain("knowledge");
		await new MCPCommandController(context).handle("/mcp disable knowledge");
		expect((await readMcpConfig(getMCPConfigPath("user", env.projectDir))).disabledServers).toContain("knowledge");
		expect(await collectMcpServerNames(context, undefined, false, false)).not.toContain("knowledge");
	}, 10_000);

	it("reloads, moves, and releases a PI session's read-only research connection", async () => {
		await using kit = new LeanSessionKit("pi-research-mcp-");
		await using cleanup = new AsyncDisposableStack();
		const configPath = getMCPConfigPath("project", env.projectDir);
		const fixturePath = path.join(import.meta.dir, "../fixtures/many-tools-mcp.ts");
		const configure = (...args: string[]) =>
			writeMcpConfig(configPath, {
				mcpServers: {
					knowledge: {
						type: "stdio",
						command: process.execPath,
						args: [fixturePath, "--read-only-hints", ...args],
					},
				},
			});
		await configure();
		const session = await kit.start({
			cwd: env.projectDir,
			agentDir: env.agentDir,
			bindProcessState: false,
			piMode: true,
			restrictToolNames: true,
			enableMCP: true,
			settings: Settings.isolated({
				"mcp.allowedServers": ["knowledge", "new-project"],
				"mcp.enableProjectConfig": true,
				"mcp.idleStopMinutes": 0,
			}),
		});
		const controller = new MCPCommandController(
			createInteractiveModeContext({ session, settings: session.settings }),
		);
		const research = await session.researchMCP?.();
		if (!research) throw new Error("No PI research connection");
		const follower = cleanup.adopt(executor.followMCPTools(research, { scope: "scan", readOnly: true }), view =>
			view.dispose(),
		);
		const toolName = (index: number) => `mcp__knowledge_${manyToolName(index)}`;
		const researchTools = () =>
			follower
				.proxyTools()
				.map(tool => tool.name)
				.sort();
		expect(researchTools()).toEqual([toolName(0), toolName(3)]);

		await configure("--revoke-first-read-only");
		await controller.handle("/mcp reload");
		expect(researchTools()).toEqual([toolName(3)]);

		await controller.handle("/mcp disable knowledge");
		expect((await session.researchMCP?.())?.getConnectedServers()).toEqual([]);
		expect(researchTools()).toEqual([]);
		await controller.handle("/mcp enable knowledge");
		expect(researchTools()).toEqual([toolName(3)]);
		const target = kit.dir.join("other-project");
		await writeMcpConfig(getMCPConfigPath("project", target), {
			mcpServers: {
				"new-project": { type: "stdio", command: process.execPath, args: [fixturePath, "--read-only-hints"] },
			},
		});
		await session.moveSession(target, kit.dir.join("sessions"));
		await session.refreshProjectScope();
		const movedResearch = await session.researchMCP?.();
		expect(movedResearch?.getConnectedServers()).toEqual(["new-project"]);
		expect(researchTools()).toEqual([`mcp__new_project_${manyToolName(0)}`, `mcp__new_project_${manyToolName(3)}`]);
		expect(session.getAllToolNames().some(name => name.startsWith("mcp__"))).toBe(false);
		const pid = movedResearch?.describeServer("new-project")?.runtime?.pid;
		if (pid === undefined) throw new Error("Missing local MCP process");
		expect(process.kill(pid, 0)).toBe(true);
		await session.dispose();
		expect(() => process.kill(pid, 0)).toThrow();
	}, 10_000);
});

// Test native tool and result delivery, not how a model chooses to split or number SRs.
it("reviews saved solution documents without a patch or rewriting the files", async () => {
	await using kit = new LeanSessionKit("@pi-solution-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const root = kit.dir.path();
	const cwd = path.join(root, "app");
	await fs.mkdir(cwd);
	await Bun.$`git init -q`.cwd(root).quiet();
	const ir = "docs/areq/IR-123";
	const requirements = "# CSV export\nOperators export only visible rows.\n";
	await Bun.write(path.join(root, ir, "requirements.md"), requirements);
	const { mode, session } = await openDocumentMode(kit, cleanup, cwd);
	const finding = "SR-002 does not specify how empty exports are reported.";
	using reviewer = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => ({
		...finishedVibeRun(options),
		output: finding,
	}));
	const model = createMockModel({
		responses: [{ content: [read("solution-ir", `../${ir}/requirements.md`)] }],
		handler: { content: ["Ready to discuss the split."] },
	});
	session.agent.streamFn = model.stream;
	await mode.handleVibeModeCommand("Plan the visible-row export.", undefined, "solution");
	await session.waitForIdle();
	expect(JSON.stringify(model.calls[0]?.context.messages)).toMatch(
		/primary working directory itself if no Git repository/,
	);
	const source = result(session, "solution-ir");
	expect(source.isError, text(source)).toBe(false);
	expect(text(source)).toContain("Operators export only visible rows.");

	const draft = `${ir}/SR-001/design.md`;
	const body = "# Use the existing visible-row filter for the export query\n";
	await prompt(
		session,
		"Save the approved solution draft.",
		call("save-draft", "write", { path: `../${draft}`, content: body }),
	);
	const saved = result(session, "save-draft");
	expect(saved.isError, text(saved)).toBe(false);
	expect(await fs.readFile(path.join(root, draft), "utf8")).toBe(body);
	expect(reviewer).not.toHaveBeenCalled();

	const assignment = `Review coverage and acceptance criteria in ../${ir}/requirements.md and ../${draft}.`;
	session.agent.streamFn = createMockModel({
		responses: [
			{ content: [call("review", "vibe_spawn", { cli: "reviewer", prompt: assignment })] },
			() => {
				const spawn = result(session, "review");
				expect(spawn.isError, text(spawn)).toBe(false);
				const worker = (spawn.details as VibeToolDetails).spawned;
				if (!worker) throw new Error("No reviewer started");
				return { content: [call("review-result", "vibe_wait", { sessions: [worker.id], timeout: 1 })] };
			},
		],
		handler: { content: [finding] },
	}).stream;
	expect(await session.prompt("Review the saved solution for acceptance gaps. Do not change any drafts.")).toBe(true);
	const review = result(session, "review-result");
	expect(review.isError, text(review)).toBe(false);
	expect(text(review)).toContain(finding);
	expect(reviewer).toHaveBeenCalledTimes(1);
	expect(reviewer).toHaveBeenCalledWith(
		expect.objectContaining({ agent: expect.objectContaining({ name: "reviewer" }), assignment }),
	);
	const reviewInstructions = reviewer.mock.calls[0]?.[0].agent.systemPrompt ?? "";
	expect(reviewInstructions).toContain("NEVER require a patch");
	expect(reviewInstructions).not.toContain("MUST overlap diff");
	expect(getBundledAgent("reviewer")?.systemPrompt).toContain("MUST overlap diff");
	expect(await fs.readFile(path.join(root, ir, "requirements.md"), "utf8")).toBe(requirements);
	expect(await fs.readFile(path.join(root, draft), "utf8")).toBe(body);
}, 15_000);
