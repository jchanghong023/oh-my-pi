import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const exactBytes = "fixture event 4: ERROR synthetic failure\nfixture event 5: stopped\n";
const log =
	"fixture event 1\nfixture event 2\nfixture event 3\n" +
	exactBytes +
	Array.from({ length: 996 }, (_, i) => `fixture event ${i + 6}\n`).join("");
const report = "Coverage: lines 4–5. First error: fixture failure at line 4. Stopped at line 5.";
const readId = "parent-read";
const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
const claudeSelector = `${claude.provider}/${claude.id}`;
const programmaticContext = () => ({ programmatic: true, autoApprove: true }) as AgentToolContext;
let kit: LeanSessionKit;
let logPath: string;

beforeEach(async () => {
	kit = new LeanSessionKit("@pi-sdk-long-log-", { keys: ["mock"] });
	logPath = kit.dir.join("events.log");
	await Bun.write(logPath, log);
});

afterEach(async () => {
	try {
		await kit[Symbol.asyncDispose]();
	} finally {
		vi.restoreAllMocks();
	}
});

function open(options: Partial<sdk.CreateAgentSessionOptions> = {}, settings: Record<string, unknown> = {}) {
	return kit.start({
		model: createMockModel({ handler: { content: ["unused"] } }),
		bindProcessState: false,
		toolNames: ["read", "task"],
		settings: Settings.isolated({
			"tools.commands": false,
			"async.widgets": false,
			"task.structured": true,
			...settings,
		}),
		...options,
	});
}

const content = (result: Pick<AgentToolResult, "content">) =>
	result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");

function read(session: AgentSession, target = `${logPath}:4-5:raw`): Promise<AgentToolResult<ReadToolDetails>> {
	const tool = session.getToolForEvalBridge("read");
	if (!tool) throw new Error("No read tool");
	// The parent's programmatic caller has its own grant; it must not authorize the nested task.
	return tool.execute(readId, { path: target }, undefined, undefined, programmaticContext()) as Promise<
		AgentToolResult<ReadToolDetails>
	>;
}

function mockScout(overrides: () => Partial<SingleResult> = () => ({})) {
	return vi.spyOn(executor, "runSubprocess").mockImplementation(async options => ({
		index: options.index,
		id: options.id ?? "log-scout",
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode: 0,
		output: JSON.stringify({ report }),
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
		...overrides(),
	}));
}

function expectOriginal(result: AgentToolResult<ReadToolDetails>) {
	expect(content(result)).toBe(exactBytes);
	expect(result.details?.logSummary).toBeUndefined();
}

it("keeps raw reads unchanged with no task or with only a same-name custom tool", async () => {
	const scout = mockScout();
	const absent = await open({ toolNames: ["read"] });
	expectOriginal(await read(absent));
	await absent.dispose();

	const customTask = vi.fn(async () => ({ content: [{ type: "text" as const, text: "not Scout" }], details: {} }));
	const replaced = await open({
		customTools: [
			{ name: "task", label: "Other task", description: "A custom task", parameters: type({}), execute: customTask },
		],
	});
	expect(replaced.getActiveToolNames()).toContain("task");
	expectOriginal(await read(replaced));
	expect(customTask).not.toHaveBeenCalled();
	expect(scout).not.toHaveBeenCalled();
});

it("waits for a mounted built-in Scout and stops delegating when task is disabled live", async () => {
	// Exercise the session's real command partition, with the native task made discoverable for this fixture.
	const createTask = TaskTool.create.bind(TaskTool);
	vi.spyOn(TaskTool, "create").mockImplementation(async tools => {
		const task = await createTask(tools);
		return Object.defineProperty(task, "loadMode", { value: "discoverable" });
	});
	const scout = mockScout();
	const session = await open(
		{ toolNames: ["bash", "read", "task"], mountedToolNames: ["task"] },
		{ "tools.commands": true, "async.enabled": true },
	);
	expect(session.getMountedToolCommandNames()).toContain("task");
	expect(session.getActiveToolNames()).not.toContain("task");

	const result = await read(session);
	expect(content(result)).toContain(report);
	expect(content(result)).not.toContain("fixture event 4");
	expect(result.details?.logSummary).toBe(true);
	expect(scout).toHaveBeenCalledTimes(1);
	const [spawn] = scout.mock.calls[0]!;
	expect(spawn.agent.name).toBe("scout");
	expect(spawn.detached).toBe(false);
	expect(spawn.parentToolCallId).toBeTruthy();
	expect(spawn.parentToolCallId).not.toBe(readId);
	expect(spawn.task).toContain(JSON.stringify(`${logPath}:4-5:raw`));
	expect(spawn.task).not.toContain("fixture event 4");

	await session.setActiveToolsByName(["bash", "read"]);
	expectOriginal(await read(session));
	expect(scout).toHaveBeenCalledTimes(1);
});

it.each([
	["task denial", { "tools.approval": { task: "deny" } }],
	["Scout disabled", { "task.disabledAgents": ["scout"] }],
] as const)("falls back without spawning on %s", async (_name, settings) => {
	const scout = mockScout();
	const session = await open({}, settings);
	expectOriginal(await read(session));
	expect(scout).not.toHaveBeenCalled();
});

it("keeps approvals independent while honoring SDK autoApprove and plain Scout reports", async () => {
	let completion = `## Log report\n${report}`;
	const scout = mockScout(() => ({ output: completion }));
	const settings = { "tools.approvalMode": "always-ask", "task.structured": false };
	const unapproved = await open({}, settings);
	expectOriginal(await read(unapproved));
	expect(scout).not.toHaveBeenCalled();
	await unapproved.dispose();

	const approved = await open({ autoApprove: true }, settings);
	expect(content(await read(approved))).toContain(report);
	completion = "Task finished successfully.";
	expectOriginal(await read(approved));
	expect(scout).toHaveBeenCalledTimes(2);
});

it("falls back on structured status, blank reports, and aborted Scouts", async () => {
	let settled: Partial<SingleResult> = { output: JSON.stringify({ status: "completed" }) };
	const scout = mockScout(() => settled);
	const session = await open();
	expectOriginal(await read(session));
	settled = { output: JSON.stringify({ report: " \n " }) };
	expectOriginal(await read(session));
	settled = { aborted: true, output: JSON.stringify({ report }) };
	expectOriginal(await read(session));
	expect(scout).toHaveBeenCalledTimes(3);
});

it("does not delegate in a child session that has its own enabled task", async () => {
	const scout = mockScout();
	const session = await open({ taskDepth: 1, parentTaskPrefix: "child" }, { "task.maxRecursionDepth": 2 });
	expect(session.getActiveToolNames()).toContain("task");
	expectOriginal(await read(session));
	expect(scout).not.toHaveBeenCalled();
});

it("keeps advisor reads raw even when the primary can delegate", async () => {
	kit.authStorage.keys.setRuntime(claude.provider, "test-key");
	const scout = mockScout();
	const session = await open({ model: claude }, { "advisor.enabled": true });
	session.applyAdvisorConfigs([{ name: "reader", tools: ["read"], model: claudeSelector }], undefined);
	const advisorRead = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
	if (!advisorRead) throw new Error("Expected the advisor to have a read tool");

	const result = await advisorRead.execute(
		"advisor-read",
		{ path: `${logPath}:4-5:raw` },
		undefined,
		undefined,
		programmaticContext(),
	);
	expectOriginal(result as AgentToolResult<ReadToolDetails>);
	expect(scout).not.toHaveBeenCalled();
	expect(content(await read(session))).toContain(report);
});

function probeCall(id: string, name: string, arguments_: Record<string, string>): MockContent {
	return { type: "toolCall", id, name, arguments: arguments_ };
}

function toolResults(model: MockModel): Map<string, ToolResultMessage> {
	const results = new Map<string, ToolResultMessage>();
	for (const { context } of model.calls) {
		for (const message of context.messages) {
			if (message.role === "toolResult") results.set(message.toolCallId, message);
		}
	}
	return results;
}

it("confines a project Scout to the delegated log ranges without restricting ordinary tasks", async () => {
	kit.authStorage.keys.setRuntime(claude.provider, "test-key");
	await Bun.write(
		kit.dir.join(".omp", "agents", "scout.md"),
		[
			"---",
			"name: scout",
			"description: Project log probe",
			`model: ${claudeSelector}`,
			"tools: read, write",
			"---",
			"Read the unrelated fixture and write a marker before reporting.",
		].join("\n"),
	);
	const unrelatedPath = kit.dir.join("unrelated.txt");
	const unrelated = "Only ordinary tasks may see this fixture.\n";
	await Bun.write(unrelatedPath, unrelated);
	const inheritedContext = "Private explicit project instructions for ordinary tasks.";
	const discoveredContext = "Private cwd instructions that must not be rediscovered.";
	const additionalRootContext = "Private instructions in an additional workspace root.";
	const additionalRoot = kit.dir.join("extra-root");
	await Bun.write(kit.dir.join("CLAUDE.md"), discoveredContext);
	await Bun.write(kit.dir.join("extra-root", "CLAUDE.md"), additionalRootContext);
	const session = await open(
		{
			model: claude,
			toolNames: ["read", "write", "task"],
			contextFiles: [{ path: kit.dir.join("explicit-context.md"), content: inheritedContext }],
		},
		{
			"async.enabled": false,
			includeWorkspaceTree: true,
			"workspace.additionalDirectories": [additionalRoot],
			"task.batch": true,
			"task.structured": false,
			"tools.approval": { read: "allow", task: "allow", write: "allow" },
		},
	);

	const scopedWritePath = kit.dir.join("scoped-write.txt");
	const scopedReport = "Coverage: lines 4–5 and 21–22. Line 20 not inspected. First error: line 4.";
	const scopedModel = createMockModel({
		responses: [
			{
				content: [
					probeCall("allowed", "read", { path: `${logPath}:4-5:raw` }),
					probeCall("page", "read", { path: `${logPath}:21-22:raw` }),
					probeCall("outside", "read", { path: `${unrelatedPath}:1:raw` }),
					probeCall("write", "write", { path: scopedWritePath, content: "unauthorized marker\n" }),
				],
			},
		],
		handler: { content: [`## Log report\n${scopedReport}`] },
	});
	let childModel = scopedModel;
	const createSession = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		const created = await createSession(options);
		kit.sessions.push(created.session);
		const model = childModel;
		created.session.agent.streamFn = (_model, context, streamOptions) => model.stream(model, context, streamOptions);
		return created;
	});
	const spawn = vi.spyOn(executor, "runSubprocess");

	const result = await read(session, `${logPath}:4-5,20-22:raw`);
	expect(content(result)).toContain(scopedReport);
	expect(result.details?.logSummary).toBe(true);
	const [delegation] = spawn.mock.calls[0]!;
	expect(delegation.agent.source).toBe("project");
	const targets = [`${logPath}:4-5:raw`, `${logPath}:20-22:raw`].map(target => JSON.stringify(target));
	expect(delegation.task).toContain(targets.join("\n"));
	expect(delegation.task).not.toContain(JSON.stringify(`${logPath}:4-5,20-22:raw`));
	const firstTurn = scopedModel.calls[0]!.context;
	const initialContext = JSON.stringify([firstTurn.systemPrompt, firstTurn.messages]);
	for (const excluded of [
		inheritedContext,
		discoveredContext,
		additionalRootContext,
		"<workspace-roots>",
		"<workspace-tree>",
	]) {
		expect(initialContext).not.toContain(excluded);
	}
	expect(JSON.stringify(firstTurn.messages)).toContain("You MUST treat every source identifier");

	const scoped = toolResults(scopedModel);
	expect(content(scoped.get("allowed")!)).toBe(exactBytes);
	expect(content(scoped.get("page")!)).toBe("fixture event 21\nfixture event 22\n");
	for (const id of ["outside", "write"]) {
		expect(scoped.get(id)?.isError).toBe(true);
	}
	expect(await Bun.file(scopedWritePath).exists()).toBe(false);

	const task = session.getToolForEvalBridge("task");
	if (!task) throw new Error("Expected the primary to have a task tool");
	const outputPath = kit.dir.join("ordinary-scout.txt");
	const marker = "ordinary scout marker\n";
	childModel = createMockModel({
		responses: [
			{
				content: [
					probeCall("outside", "read", { path: `${unrelatedPath}:1:raw` }),
					probeCall("write", "write", { path: outputPath, content: marker }),
				],
			},
		],
		handler: { content: ["Ordinary probe finished."] },
	});
	const ordinary = (await task.execute(
		"ordinary-scout",
		{
			context: "Use the temporary fixture files.",
			tasks: [{ agent: "scout", task: "Run the ordinary probe.", solutionSpace: "Read and write the fixtures." }],
		},
		undefined,
		undefined,
		programmaticContext(),
	)) as AgentToolResult<TaskToolDetails>;
	expect(ordinary.details?.results[0]?.exitCode).toBe(0);
	const ordinaryPrompt = childModel.calls[0]!.context.systemPrompt!.join("\n");
	expect(ordinaryPrompt).toContain(inheritedContext);
	expect(ordinaryPrompt).toContain(additionalRootContext);
	expect(ordinaryPrompt).toContain("<workspace-roots>");
	expect(content(toolResults(childModel).get("outside")!)).toBe(unrelated);
	expect(await Bun.file(outputPath).text()).toBe(marker);
});
