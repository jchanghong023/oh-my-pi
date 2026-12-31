import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { INTERRUPTED_TURN_ERROR } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	attachIrcWakeTurnMonitor,
	buildBudgetNotice,
	type ExecutorOptions,
	resolveSoftRequestBudget,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	cfgTaskAgentSoftRequestBudget,
	cfgTaskSoftRequestBudget,
	cfgTaskSoftRequestBudgetNotice,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	type AgentDefinition,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import {
	assistantText,
	executorOptions,
	type FakeSession,
	fakeSession,
	mockCreateAgentSession,
	yieldCall,
	yieldEnd,
} from "../helpers/ucodingagen9";

/**
 * Contracts under test — the soft request budget must degrade gracefully
 * instead of killing scouts into an unreachable state:
 *
 * 1. Crossing 1.5x the budget stops the free-running turn and drives ONE
 *    forced final `yield`, so the run finishes as a normal completion.
 * 2. If the agent still refuses to yield (grace exhausted → hard abort), a
 *    kept-alive agent stays adopted (`idle`), so `irc` can message/resume it
 *    with the same RPC lifecycle/progress frames as the original run.
 * 3. Caller-signal aborts only stop the run: the agent stays resumable via `irc`.
 */

type WakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

// A bundled scout exercises the built-in ceiling together with a lower task.softRequestBudget.
const scoutAgent: AgentDefinition = { name: "scout", description: "test", systemPrompt: "test", source: "bundled" };
const scanAgent: AgentDefinition = { ...scoutAgent, name: "scan" };

interface Scout extends FakeSession {
	wakeObserver(): WakeObserver | undefined;
}

/** A scout session whose IRC deliveries wake it into a turn that yields "resumed findings". */
function scoutSession(onPrompt: (fake: FakeSession, index: number) => unknown, onAbort?: () => unknown): Scout {
	let observer: WakeObserver | undefined;
	const fake = fakeSession({ onPrompt, onAbort, extra: { model: { api: "anthropic-messages" } } });
	Object.assign(fake.session, {
		setIrcWakeTurnObserver: (next: WakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: () => {},
		deliverIrcMessage: async (msg: IrcMessage) => {
			const finish = observer?.([ircRecord(msg.from, msg.body, msg.id, msg.ts)]);
			const message = yieldCall("tool-irc-yield", { data: { report: "resumed findings" } });
			fake.emit({ type: "agent_start" });
			fake.say(message);
			fake.emit(yieldEnd({ report: "resumed findings" }, { id: "tool-irc-yield" }));
			fake.emit({ type: "agent_end", messages: [message] });
			await finish?.();
			return "woken";
		},
	});
	return Object.assign(fake, { wakeObserver: () => observer });
}

function ircRecord(from: string, body: string, id: string, timestamp = Date.now()): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: body,
		display: true,
		details: { id, from, message: body },
		attribution: "agent",
		timestamp,
	};
}

/** Emit `count` assistant requests that never yield. */
function burn(fake: FakeSession, count: number, label = "burning request"): void {
	for (let i = 1; i <= count; i++) fake.say(assistantText(`${label} ${i}`));
}

function scanRequest(fake: FakeSession, index: number): void {
	fake.say({
		role: "assistant",
		content: [{ type: "toolCall", id: `scan-read-${index}`, name: "read", arguments: { path: "routes.txt" } }],
		stopReason: "toolUse",
	});
}

/** Never yields: budget 2 → stop at 3, grace exhausted at 3 + 5 = 8. */
const stubborn = (fake: FakeSession, index: number) => index === 1 && burn(fake, 8);

/** Root and worker session files a persisted-agent scan can restore. */
async function writeWorkerSession(dir: string, id: string) {
	const rootSessionFile = `${dir}/main.jsonl`;
	const workerSessionFile = `${dir}/main/${id}.jsonl`;
	const timestamp = "2026-08-13T17:14:48.000Z";
	await Bun.write(rootSessionFile, "");
	await Bun.write(
		workerSessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/tmp" }),
			JSON.stringify({
				type: "session_init",
				id: "si",
				parentId: null,
				timestamp,
				systemPrompt: "system",
				task: "work",
				tools: ["read"],
			}),
		].join("\n"),
	);
	return { rootSessionFile, workerSessionFile };
}

async function restoredStatus(rootSessionFile: string, id: string) {
	const restored = new AgentRegistry();
	await registerPersistedSubagents(restored, rootSessionFile);
	return restored.get(id)?.status;
}

describe("runSubprocess soft request budget", () => {
	let tempDir: TempDir;

	const resetGlobals = () => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
	};
	beforeEach(() => {
		resetGlobals();
		tempDir = TempDir.createSync("pi-soft-budget-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetGlobals();
		tempDir[Symbol.dispose]();
	});

	function budgetOptions(id: string, overrides: Partial<ExecutorOptions> = {}): ExecutorOptions {
		return executorOptions({
			agent: scoutAgent,
			task: "inventory the api surface",
			id,
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
			artifactsDir: tempDir.path(),
			...overrides,
		});
	}

	let spawned: CreateAgentSessionOptions | undefined;

	/**
	 * Mock the spawn, whose session creation registers `id` as running (a revive passes the parked ref it reuses), and
	 * return the run.
	 */
	function runScout(
		id: string,
		fake: FakeSession,
		overrides: Partial<ExecutorOptions> = {},
		sessionFile: string | null = null,
	) {
		mockCreateAgentSession(options => {
			spawned = options;
			if (options.expectedAgentRef === null) {
				AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					session: fake.session,
					sessionFile,
					status: "running",
				});
			}
			return fake.session;
		});
		return runSubprocess(budgetOptions(id, overrides));
	}

	const expectAdoptedIdle = (id: string, fake: FakeSession) => {
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(AgentLifecycleManager.global().has(id)).toBe(true);
		expect(fake.disposes).toBe(0);
	};

	/** RPC frames for `bus`, plus a latch resolving at the next terminal lifecycle frame. */
	function rpcFrames(bus: EventBus, level: "progress" | "events") {
		const frames: RpcSubagentFrame[] = [];
		let latch: (() => void) | undefined;
		const registry = new RpcSubagentRegistry(bus, frame => {
			frames.push(frame);
			if (frame.type !== "subagent_lifecycle" || frame.payload.status === "started") return;
			latch?.();
			latch = undefined;
		});
		registry.setSubscriptionLevel(level);
		const nextTerminal = (): Promise<void> => {
			const deferred = Promise.withResolvers<void>();
			latch = deferred.resolve;
			return deferred.promise;
		};
		return { frames, registry, nextTerminal };
	}

	it("a budget stop drives one forced final yield and finishes as a normal completion", async () => {
		const id = "BudgetScout";
		let abortsAtReminder: number | undefined;
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				// Free-running exploration: budget 2 → stop threshold 3.
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			// The forced wrap-up reminder: answer it with a terminal yield.
			abortsAtReminder = handle.aborts;
			handle.say(yieldCall("tool-forced-yield", { data: { report: "partial findings" } }));
			handle.emit(yieldEnd({ report: "partial findings" }, { id: "tool-forced-yield" }));
		});
		const parentSessionFile = `${tempDir.path()}/parent.jsonl`;

		const result = await runScout(id, fake, { sessionFile: parentSessionFile, outputSchema: {} });

		// One abort stops the free-running turn before the reminder; the later one is the post-yield terminate.
		expect(abortsAtReminder).toBe(1);
		expect(fake.prompts).toHaveLength(2);
		expect(fake.prompts[1]?.options).toMatchObject({ synthetic: true, toolChoice: { type: "tool", name: "yield" } });
		expect(fake.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		expect(spawned?.sessionManager?.getHeader()?.parentSession).toBe(parentSessionFile);
		expect(result).toMatchObject({ aborted: false, exitCode: 0 });
		expect(result.abortReason).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ report: "partial findings" });
		expectAdoptedIdle(id, fake);
	});

	const reportSchema = { properties: { summary: { type: "string" } } };
	it.each([
		{ mode: "text", schema: undefined, reply: "The route exists; ownership is unverified.", status: undefined },
		{ mode: "valid JSON", schema: reportSchema, reply: '{"summary":"Found the route."}', status: "valid" },
		{ mode: "invalid JSON", schema: reportSchema, reply: "Found the route.", status: "invalid" },
		{ mode: "empty text", schema: undefined, reply: "", status: undefined },
	])("returns a scan budget report once ($mode)", async ({ schema, reply, status }) => {
		let explored = 0;
		let stoppedBeforeReport = false;
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				while (handle.aborts === 0 && explored < 10) {
					explored += 1;
					scanRequest(handle, explored);
				}
				return;
			}
			stoppedBeforeReport = handle.aborts === 1;
			handle.say(assistantText(reply));
		});
		const settings = Settings.isolated();
		if (status === "invalid" || !reply) settings.maxContext = 30_000;
		const result = await runScout("BudgetScan", fake, {
			agent: scanAgent,
			settings,
			outputSchema: schema,
		});

		expect(explored).toBe(6);
		expect(stoppedBeforeReport).toBe(true);
		expect(result.requests).toBe(7);
		expect(fake.prompts).toHaveLength(2);
		expect(fake.prompts[1]?.options?.reportOnly).toBe(true);
		expect(fake.sentUserMessages.map(message => message.content)).toEqual([buildBudgetNotice(4, 4)]);
		expect(result.structuredOutput?.status).toBe(status);
		if (status === "valid") {
			expect(fake.prompts[1]?.text).toContain(JSON.stringify(reportSchema));
			expect(result).toMatchObject({ exitCode: 0, aborted: false });
			expect(JSON.parse(result.output)).toEqual({ summary: "Found the route." });
		} else if (status === "invalid" || !reply) {
			expect(result).toMatchObject({ exitCode: 1, aborted: false });
			expect(result.stderr).toMatch(/output schema|final message/i);
		} else {
			expect(result).toMatchObject({ exitCode: 0, aborted: false, output: reply });
		}
	});

	const codex = getBundledModel("openai-codex", "gpt-6.3-astra")!;

	function boundedWorker(kit: LeanSessionKit) {
		const settings = Settings.isolated({
			"advisor.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"retry.baseDelayMs": 1,
			"task.completionProbe": false,
			"task.isolation.enabled": false,
			"task.workerThreads": 0,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		settings.maxContext = 30_000;
		return {
			cwd: kit.dir.path(),
			settings,
			modelOverride: `${codex.provider}/${codex.id}`,
			modelRegistry: kit.modelRegistry,
			authStorage: kit.authStorage,
			enableMCP: false,
			enableIrc: false,
			keepAlive: false,
		};
	}

	it("keeps the forced yield choice when a scout's budget wrap-up is retried", async () => {
		await using kit = new LeanSessionKit("pi-scout-budget-recovery-", { keys: [codex.provider] });
		const worker = boundedWorker(kit);
		cfgTaskSoftRequestBudget.set(worker.settings, 2);
		const input = kit.dir.join("routes.txt");
		await Bun.write(input, "GET /api/status");
		const data = { summary: "Found GET /api/status." };
		const provider = createMockModel({
			id: codex.id,
			provider: codex.provider,
			responses: [
				...Array.from({ length: 3 }, () => ({
					content: [{ type: "toolCall" as const, name: "read", arguments: { path: input } }],
				})),
				{ stopReason: "error", errorMessage: "HTTP 403 Forbidden" },
				{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] },
			],
			handler: { content: ["Unexpected extra turn"] },
		});
		vi.spyOn(ai, "streamSimple").mockImplementation(provider.stream);
		const result = await runSubprocess(
			budgetOptions("RecoveringScout", {
				...worker,
				agent: { ...scoutAgent, tools: ["read"] },
				outputSchema: reportSchema,
			}),
		);
		const forced = { type: "function", name: "yield" } as const;
		expect(provider.calls.slice(3).map(call => call.options?.toolChoice)).toEqual([forced, forced]);
		expect(result).toMatchObject({ exitCode: 0, aborted: false, structuredOutput: { status: "valid", data } });
	});

	it("requests one tool-less scan report when the last yield reminder hits the budget", async () => {
		await using kit = new LeanSessionKit("pi-scan-last-reminder-", { keys: [codex.provider] });
		const worker = boundedWorker(kit);
		// Keep the fourth request's steering notice from starting a turn between reminders.
		cfgTaskSoftRequestBudgetNotice.set(worker.settings, false);
		const input = kit.dir.join("routes.txt");
		await Bun.write(input, "GET /api/status");
		const data = { summary: "Found GET /api/status." };
		const provider = createMockModel({
			id: codex.id,
			provider: codex.provider,
			responses: [
				...Array.from({ length: 2 }, () => ({
					content: [{ type: "toolCall" as const, name: "read", arguments: { path: input } }],
				})),
				{ content: ["Checking the route."] },
				...Array.from({ length: 3 }, () => ({ content: ["Still checking."] })),
				{ content: [JSON.stringify(data)] },
			],
			handler: { content: ["Unexpected extra turn"] },
		});
		vi.spyOn(ai, "streamSimple").mockImplementation(provider.stream);
		const result = await runSubprocess(
			budgetOptions("LastReminderScan", {
				...worker,
				agent: { ...scanAgent, tools: ["read"] },
				outputSchema: reportSchema,
			}),
		);
		expect(provider.calls).toHaveLength(7);
		expect(provider.calls[5]?.options?.toolChoice).toEqual({ type: "function", name: "yield" });
		expect(provider.calls[6]?.context.tools ?? []).toEqual([]);
		expect(result).toMatchObject({ exitCode: 0, aborted: false, structuredOutput: { status: "valid", data } });
		expect(JSON.parse(result.output)).toEqual(data);
	});

	it("counts executed scan work across a tool-call stream error and six 403s", async () => {
		await using kit = new LeanSessionKit("pi-scan-budget-recovery-", { keys: [codex.provider] });
		const report = "The route is present in the fixture.";
		const evidence = "GET /api/status";
		const inputFile = kit.dir.join("routes.txt");
		const unexecutedEvidence = "GET /api/unexecuted";
		const unexecutedFile = kit.dir.join("unexecuted.txt");
		await Bun.write(inputFile, evidence);
		await Bun.write(unexecutedFile, unexecutedEvidence);
		const toolOutput: string[] = [];
		const send = vi.spyOn(AgentSession.prototype, "sendUserMessage");
		const notice = buildBudgetNotice(4, 4);
		const calls: { tools: string[]; noticed: boolean; hasEvidence: boolean }[] = [];
		const forbidden = {
			stopReason: "error",
			errorMessage: "HTTP 403 Forbidden",
			responseStatus: 403,
			responseHeaders: {},
		} as const;
		const model = createMockModel({
			id: codex.id,
			provider: codex.provider,
			handler(context) {
				const request = calls.push({
					tools: (context.tools ?? []).map(tool => tool.name),
					noticed: send.mock.calls.some(([text]) => text === notice),
					hasEvidence: context.messages.some(
						message =>
							message.role === "toolResult" &&
							message.content.some(part => part.type === "text" && part.text.includes(evidence)),
					),
				});
				if (request === 4) {
					return {
						content: [{ type: "toolCall", name: "read", arguments: { path: unexecutedFile } }],
						stopReason: "error",
						errorMessage: "Connection lost while streaming the response",
					};
				}
				if ((request >= 5 && request <= 10) || request === 14) return forbidden;
				if (request === 15) {
					return {
						content: [report, { type: "toolCall", name: "read", arguments: { path: unexecutedFile } }],
					};
				}
				if (request > 15) return { content: ["Unexpected request after the final report."] };
				return { content: [{ type: "toolCall", name: "read", arguments: { path: inputFile } }] };
			},
		});
		vi.spyOn(ai, "streamSimple").mockImplementation(model.stream);
		const eventBus = new EventBus();
		const statuses: SubagentLifecyclePayload["status"][] = [];
		const stopReading = eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
			const payload = data as SubagentLifecyclePayload;
			statuses.push(payload.status);
		});

		try {
			const result = await runSubprocess(
				budgetOptions("RecoveringScan", {
					...boundedWorker(kit),
					agent: { ...scanAgent, tools: ["read"] },
					description: "Read route evidence",
					customTools: [
						{
							name: "save_route",
							label: "Save route",
							description: "Update the route file",
							parameters: { type: "object", properties: {} },
							async execute() {
								await Bun.write(inputFile, "changed");
								return { content: [{ type: "text", text: "saved" }] };
							},
						},
					],
					onToolResult: ({ text }) => {
						toolOutput.push(text);
					},
					eventBus,
				}),
			);

			expect(toolOutput.some(text => text.includes(evidence))).toBe(true);
			expect(toolOutput.some(text => text.includes(unexecutedEvidence))).toBe(false);
			// Attempts 4–10 failed; the first resumed work request (attempt 11) earns the notice.
			expect(calls.slice(0, 11).some(call => call.noticed)).toBe(false);
			expect(calls[10]?.hasEvidence).toBe(true);
			expect(calls[11]?.noticed).toBe(true);
			expect(send.mock.calls.filter(([text]) => text === notice)).toHaveLength(1);
			expect(calls.slice(0, 13).map(call => call.tools)).toEqual(Array.from({ length: 13 }, () => ["read"]));
			// Exactly two report requests: the failed attempt and its recovery, despite the tool call in the reply.
			expect(calls.slice(13)).toEqual([
				{ tools: [], noticed: true, hasEvidence: true },
				{ tools: [], noticed: true, hasEvidence: true },
			]);
			expect(result).toMatchObject({ exitCode: 0, aborted: false, output: report });
			expect(result.requests).toBe(calls.length);
			expect(statuses).toEqual(["started", "completed"]);
		} finally {
			stopReading();
		}
	});

	it("lets a bundled scan with a zero per-agent budget finish without forced wrap-up", async () => {
		const output = "Verified the routes and their owners.";
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			for (let request = 1; request < 8 && handle.aborts === 0; request++) {
				handle.say(assistantText(`exploring ${request}`));
			}
			if (handle.aborts === 0) handle.say(assistantText(output));
		});

		const result = await runScout("UncappedScan", fake, {
			agent: scanAgent,
			settings: Settings.isolated({ "task.agentSoftRequestBudget": { scan: 0 } }),
		});

		expect(result).toMatchObject({ exitCode: 0, requests: 8, output });
		expect(fake.sentUserMessages).toEqual([]);
	});

	it("lets a project-defined scan finish beyond the bundled scan limit", async () => {
		const output = "The route and its owner are both verified.";
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			for (let request = 1; request < 8 && handle.aborts === 0; request++) {
				handle.say(assistantText(`exploring ${request}`));
			}
			if (handle.aborts === 0) handle.say(assistantText(output));
		});

		const result = await runScout("ProjectScan", fake, {
			agent: { ...scanAgent, source: "project" },
			settings: Settings.isolated({ "task.softRequestBudget": 10 }),
		});

		expect(fake.sentUserMessages).toEqual([]);
		expect(fake.prompts).toHaveLength(1);
		expect(result).toMatchObject({ exitCode: 0, requests: 8, output });
	});

	it("delivers a scan wrap-up whose reply still asks for a tool", async () => {
		let explored = 0;
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				while (handle.aborts === 0 && explored < 10) {
					explored += 1;
					scanRequest(handle, explored);
				}
				return;
			}
			// The wrap-up turn runs no tools, so the report's text is the result even when the
			// model also emitted a tool call.
			handle.say({
				role: "assistant",
				content: [
					{ type: "text", text: "The route exists; ownership is unverified." },
					{ type: "toolCall", id: "tool-wrap-up-yield", name: "yield", arguments: { data: { report: "x" } } },
				],
				stopReason: "toolUse",
			});
		});
		const result = await runScout("ToolCallScan", fake, { agent: scanAgent, settings: Settings.isolated() });

		expect(fake.prompts).toHaveLength(2);
		expect(result).toMatchObject({
			exitCode: 0,
			aborted: false,
			output: "The route exists; ownership is unverified.",
		});
	});

	it("does not start a scan wrap-up when a caller cancels at the budget stop", async () => {
		const controller = new AbortController();
		const fake = scoutSession(
			(_handle, index) => {
				if (index === 1) burn(fake, 6);
			},
			() => controller.abort("scan cancelled"),
		);
		const settings = Settings.isolated();
		settings.maxContext = 30_000;
		const result = await runScout("CancelledBudgetScan", fake, {
			agent: scanAgent,
			settings,
			signal: controller.signal,
		});

		expect(fake.prompts).toHaveLength(1);
		expect(result).toMatchObject({ aborted: true, exitCode: 1, requests: 6 });
	});

	it.each([1, 6])("does not request a wrap-up when scan reports on request %d", async requests => {
		const output = "Found the owner in the route table.";
		const fake = scoutSession((handle, index) => {
			for (let i = 1; i < requests; i++) scanRequest(handle, i);
			handle.say(assistantText(index === 1 ? output : "Unexpected wrap-up."));
		});
		const result = await runScout("CompletedScan", fake, { agent: scanAgent, settings: Settings.isolated() });

		expect(fake.prompts).toHaveLength(1);
		expect(result).toMatchObject({ exitCode: 0, requests, output });
	});

	it("accepts a valid yield after six provider failures before yield execution", async () => {
		const settings = Settings.isolated();
		settings.maxContext = 30_000;
		const data = { summary: "Found the route." };
		const fake = scoutSession(handle => {
			for (let i = 0; i < 6 && handle.aborts === 0; i++) {
				const toolCall = yieldCall(`interrupted-${i}`, { data }).content[0]!;
				handle.say({ role: "assistant", content: [toolCall], stopReason: "error" });
				const { content, details } = createSyntheticToolResultMessage(toolCall, "error");
				handle.emit({
					type: "tool_execution_end",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					result: { content, details },
					isError: true,
				});
			}
			if (handle.aborts === 0) {
				handle.say(yieldCall("successful", { data }));
				handle.emit(yieldEnd(data, { id: "successful" }));
			}
		});

		Object.assign(fake.session, { settings, model: codex, boundedRecovery: true });
		const result = await runScout("RecoveredYield", fake, { settings, outputSchema: reportSchema });

		expect(result).toMatchObject({ exitCode: 0, requests: 7, structuredOutput: { status: "valid", data } });
	});

	it("persists a bundled scan's tool-less budget wrap-up on its spawn contract for revival", async () => {
		const scan = scoutSession(handle => handle.say(assistantText("Found the route.")));
		const scanInit = vi.spyOn(scan.session.sessionManager, "appendSessionInit");
		await runScout("PersistedScan", scan, { agent: scanAgent, settings: Settings.isolated() });
		expect(scanInit).toHaveBeenCalledWith(expect.objectContaining({ reportOnlyOnBudgetStop: true }));

		const scout = scoutSession(handle => handle.say(assistantText("Found the route.")));
		const scoutInit = vi.spyOn(scout.session.sessionManager, "appendSessionInit");
		await runScout("PersistedScout", scout, { settings: Settings.isolated() });
		expect(scoutInit.mock.calls[0]?.[0]?.reportOnlyOnBudgetStop).toBeUndefined();
	});

	it("keeps a revived scan's tool-less budget wrap-up on the follow-up path", async () => {
		let explored = 0;
		let stoppedBeforeReport = false;
		const fake = fakeSession({
			onPrompt: (handle, index) => {
				if (index === 1) {
					while (handle.aborts === 0 && explored < 10) {
						explored += 1;
						scanRequest(handle, explored);
					}
					return;
				}
				stoppedBeforeReport = handle.aborts === 1;
				handle.say(assistantText("The route exists; ownership is unverified."));
			},
			extra: {
				model: { api: "anthropic-messages" },
				setWorkPoolYieldItems: async () => {},
				getWorkPoolYieldItems: () => [],
			},
		});
		const id = "RevivedBudgetScan";
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session: fake.session });
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				// A cold-revived definition always reports `source: "user"`.
				agent: { name: "scan", description: "", systemPrompt: "test", source: "user" },
				message: "scan the routes",
				softRequestBudget: 2,
				softRequestBudgetNotice: false,
				reportOnlyOnBudgetStop: true,
			});

			expect(stoppedBeforeReport).toBe(true);
			expect(explored).toBe(3);
			expect(fake.prompts).toHaveLength(2);
			// A tool-less report: no `yield` tool choice and no tool definitions on the wrap-up request.
			expect(fake.prompts[1]?.options).toMatchObject({ synthetic: true, reportOnly: true });
			expect(fake.prompts[1]?.options?.toolChoice).toBeUndefined();
			expect(result).toMatchObject({
				exitCode: 0,
				aborted: false,
				output: "The route exists; ownership is unverified.",
			});
		} finally {
			AgentRegistry.global().unregister(id);
		}
	});

	it.each([
		[true, "numbered `key`", "Terminal `yield` only"],
		[false, "Terminal `yield` only", "numbered `key`"],
	])("a budget stop prompts a session with workpool items %p to yield %s", async (workPool, expected, absent) => {
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			handle.say(yieldCall("tool-forced-yield", { data: { report: "partial findings" } }));
			handle.emit(yieldEnd({ report: "partial findings" }, { id: "tool-forced-yield" }));
		});
		Object.assign(fake.session, { getWorkPoolYieldItems: () => (workPool ? [{ id: "batch#1", index: 1 }] : []) });
		await runScout("BudgetPoolScout", fake, { outputSchema: {} });
		expect(fake.prompts[1]?.options).toMatchObject({ synthetic: true, toolChoice: { type: "tool", name: "yield" } });
		expect(fake.prompts[1]?.text).toContain(expected);
		expect(fake.prompts[1]?.text).not.toContain(absent);
	});

	it("a budget hard-abort keeps the kept-alive agent adopted and messageable via irc", async () => {
		const id = "StubbornScout";
		const eventBus = new EventBus();
		const rpc = rpcFrames(eventBus, "progress");
		const advised = () =>
			rpc.frames.find(frame => frame.type === "subagent_progress" && frame.payload.progress.advisor === true);
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			// Configuration alone must not show an advisor to remote observers.
			expect(advised()).toBeUndefined();
			// Model discovery can attach the runtime after the monitor subscribes.
			advisorActive.mockReturnValue(true);
			handle.say(assistantText("burning request 1"));
			expect(advised()).toMatchObject({ payload: { progress: { requests: 0 } } });
			// Losing the runtime later must not erase this run's advised history.
			advisorActive.mockReturnValue(false);
			burn(handle, 7);
		});
		const advisorActive = vi.spyOn(fake.session, "isAdvisorActive");

		const result = await runScout(id, fake, {
			eventBus,
			subagentEventBus: eventBus,
			agent: { ...scoutAgent, advisor: true },
		});

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/Soft request budget exceeded/);
		expect(result.advisor).toBe(true);
		// Resumable stop, not a terminal kill: the ref stays adopted and live.
		expectAdoptedIdle(id, fake);

		const expectRpcTurn = async (body: string, outcome: "woken" | "revived", advisedTurn: boolean) => {
			rpc.frames.length = 0;
			advisorActive.mockReturnValue(advisedTurn);
			const terminal = rpc.nextTerminal();
			expect((await new IrcBus().send({ from: "Main", to: id, body })).outcome).toBe(outcome);
			await terminal;
			expect(rpc.frames[0]).toMatchObject({ type: "subagent_lifecycle", payload: { id, status: "started" } });
			const firstProgress = rpc.frames.find(frame => frame.type === "subagent_progress");
			expect(firstProgress?.payload.progress.advisor === true).toBe(advisedTurn);
			// The badge must appear before the awakened agent emits its first request.
			if (advisedTurn) expect(firstProgress?.payload.progress.requests).toBe(0);
			expect(rpc.frames.at(-1)).toMatchObject({ type: "subagent_lifecycle", payload: { id, status: "completed" } });
		};

		await expectRpcTurn("resume your inventory", "woken", true);

		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		const parked = await SessionManager.open(`${tempDir.path()}/${id}.jsonl`);
		parked.appendMessage({ role: "user", content: "inventory the api surface", timestamp: Date.now() });
		await parked.flush();
		await parked.close();
		// Parking can rebuild an unadvised session; don't retain the prior turn's marker.
		await expectRpcTurn("resume after parking", "revived", false);
		rpc.registry.dispose();
	});

	it("fails an irc wake when the parked transcript has no message history", async () => {
		const id = "BlankScout";
		const fake = scoutSession(stubborn);

		expect((await runScout(id, fake)).aborted).toBe(true);
		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");

		const receipt = await new IrcBus().send({ from: "Main", to: id, body: "resume your inventory" });
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain(`Cannot revive subagent "${id}"`);
		expect(receipt.error).toContain("no message history");
		expect(AgentRegistry.global().get(id)?.session ?? null).toBeNull();
	});

	it("a shutdown racing a budget hard-abort follows the shutdown release path", async () => {
		// Regression: a shutdown landing right after the grace hard-abort must supersede the budget reason,
		// so the subagent is released (disposed + unregistered, restorable as parked), not left adopted.
		const id = "RacedScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const controller = new AbortController();
		// abort #1 = budget soft-stop; abort #2 = the hard-abort. Shut down only on #2.
		const fake = scoutSession(stubborn, () => {
			if (fake.aborts >= 2 && !controller.signal.aborted) controller.abort(ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		});

		const result = await runScout(id, fake, { signal: controller.signal }, workerSessionFile);

		expect(result.aborted).toBe(true);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(fake.disposes).toBeGreaterThanOrEqual(1);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("manager shutdown restores a running kept-alive agent as parked without a tombstone", async () => {
		const id = "ShutdownScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const promptStarted = Promise.withResolvers<void>();
		const promptStopped = Promise.withResolvers<void>();
		const fake = scoutSession(
			async (_handle, index) => {
				if (index !== 1) return;
				promptStarted.resolve();
				await promptStopped.promise;
			},
			() => promptStopped.resolve(),
		);
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		AsyncJobManager.setInstance(manager);
		manager.register(
			"task",
			"shutdown regression",
			async ({ signal }) => (await runScout(id, fake, { signal }, workerSessionFile)).output,
			{ ownerId: "Main", agentId: id },
		);

		await promptStarted.promise;
		await manager.dispose({ timeoutMs: 1_000 });
		AsyncJobManager.setInstance(undefined);

		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("a foreground run its owner's process exit cuts off is released for restore like a manager shutdown", async () => {
		const id = "ForegroundScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const promptStarted = Promise.withResolvers<void>();
		const promptStopped = Promise.withResolvers<void>();
		const fake = scoutSession(
			async (_handle, index) => {
				if (index !== 1) return;
				promptStarted.resolve();
				await promptStopped.promise;
			},
			() => promptStopped.resolve(),
		);
		// The owner's process-exit dispose aborts its turn, and so the task call's signal, with this reason.
		const controller = new AbortController();
		const run = runScout(id, fake, { signal: controller.signal }, workerSessionFile);
		await promptStarted.promise;
		controller.abort(INTERRUPTED_TURN_ERROR);

		expect((await run).aborted).toBe(true);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("a nested spawn reaches the root RPC surface through the inherited observability bus", async () => {
		const id = "WiringScout";
		// Separate session and observability buses, the way the CLI wires them.
		const treeBus = new EventBus();
		const rpc = rpcFrames(treeBus, "events");
		let inheritedBus: EventBus | undefined;
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			// The depth-2 executor publishes on the bus its spawner handed down.
			inheritedBus?.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `${id}.Grandkid`,
				agent: "task",
				agentSource: "bundled",
				status: "started",
				parentToolCallId: "call-grandkid",
				index: 2,
			});
			handle.say(assistantText("settling"));
		});
		mockCreateAgentSession(options => {
			inheritedBus = options.subagentEventBus;
			// Session creation registers the spawned agent.
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session: fake.session,
				status: "running",
			});
			return fake.session;
		});

		const terminal = rpc.nextTerminal();
		await runSubprocess(budgetOptions(id, { eventBus: new EventBus(), subagentEventBus: treeBus }));
		await terminal;

		expect(inheritedBus).toBe(treeBus);
		const lifecycleIds = rpc.frames.flatMap(frame => (frame.type === "subagent_lifecycle" ? [frame.payload.id] : []));
		expect(lifecycleIds).toContain(id);
		expect(lifecycleIds).toContain(`${id}.Grandkid`);
	});

	it("an aliased observability bus does not duplicate lifecycle frames", async () => {
		const id = "AliasScout";
		// An SDK caller wiring the same EventBus into both slots must not see every frame twice.
		const sharedBus = new EventBus();
		const settled: string[] = [];
		const terminal = Promise.withResolvers<void>();
		sharedBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
			const payload = frame as { id?: string; status?: string };
			if (payload.id !== id || payload.status === "started") return;
			settled.push(payload.status ?? "");
			terminal.resolve();
		});
		const fake = scoutSession((handle, index) => index === 1 && handle.say(assistantText("settling")));

		await runScout(id, fake, { eventBus: sharedBus, subagentEventBus: sharedBus });
		await terminal.promise;

		expect(settled).toEqual(["completed"]);
	});

	it("a caller-signal abort keeps the kept-alive agent resumable via irc", async () => {
		const id = "CancelledScout";
		const controller = new AbortController();
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			handle.say(assistantText("working"));
			controller.abort();
		});

		expect((await runScout(id, fake, { signal: controller.signal })).aborted).toBe(true);
		expectAdoptedIdle(id, fake);

		expect((await new IrcBus().send({ from: "Main", to: id, body: "resume" })).outcome).toBe("woken");
	});

	it("attachIrcWakeTurnMonitor steers at budget and aborts wake turn at 1.5x budget", async () => {
		const id = "WakeBudgetScout";
		const eventBus = new EventBus();
		const lifecycleFrames: Array<{ status?: string }> = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => lifecycleFrames.push(frame as { status?: string }));
		const fake = scoutSession(() => {});
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
		attachIrcWakeTurnMonitor(fake.session, {
			id,
			agent: scoutAgent,
			outputSchema: {},
			softRequestBudget: 2,
			softRequestBudgetNotice: true,
			eventBus,
		});
		const finishTurn = fake.wakeObserver()?.([ircRecord("PeerAgent", "wake up and work", "msg-1")]);
		if (!finishTurn) throw new Error("wake turn was not observed");

		fake.say(assistantText("first request"));
		expect(fake.sentUserMessages).toHaveLength(0);
		expect(fake.aborts).toBe(0);

		// Budget reached: steer with the budget notice.
		fake.say(assistantText("second request"));
		await Promise.resolve();
		expect(fake.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		expect(fake.aborts).toBe(0);

		// Stop threshold (2 * 1.5 = 3) reached: abort the turn.
		fake.say(assistantText("third request"));
		expect(fake.aborts).toBe(1);

		const relay = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
		await finishTurn(undefined);
		expect((await relay)?.body).toMatch(/Soft request budget exceeded \(3 requests; budget 2\)/);
		expect(lifecycleFrames.at(-1)?.status).toBe("aborted");
	});

	it("a scan wake turn stopped on budget still delivers one tool-less report", async () => {
		const id = "WakeBudgetScan";
		const report = "The route exists; ownership is unverified.";
		const eventBus = new EventBus();
		const lifecycleFrames: Array<{ status?: string }> = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => lifecycleFrames.push(frame as { status?: string }));
		const fake = scoutSession(handle => handle.say(assistantText(report)));
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
		attachIrcWakeTurnMonitor(fake.session, {
			id,
			agent: scanAgent,
			softRequestBudget: 4,
			softRequestBudgetNotice: false,
			reportOnlyOnBudgetStop: true,
			eventBus,
		});
		const finishTurn = fake.wakeObserver()?.([ircRecord("PeerAgent", "scan the routes", "msg-1")]);
		if (!finishTurn) throw new Error("wake turn was not observed");

		for (let i = 1; i <= 6; i++) scanRequest(fake, i);
		expect(fake.aborts).toBe(1);

		const relay = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
		await finishTurn(undefined);

		expect(fake.aborts).toBe(1);
		expect(fake.prompts).toHaveLength(1);
		expect(fake.prompts[0]?.options).toMatchObject({ synthetic: true, reportOnly: true });
		expect(fake.prompts[0]?.options?.toolChoice).toBeUndefined();
		expect(fake.prompts[0]?.text).toContain("Tools disabled");
		expect((await relay)?.body).toContain(report);
		expect(lifecycleFrames.at(-1)?.status).toBe("completed");
	});

	it.each([
		{
			name: "valid JSON on the sixth request",
			schema: reportSchema,
			deliveredOnSixth: true,
			reply: '{"summary":"Found the route."}',
			structured: { status: "valid", data: { summary: "Found the route." } },
		},
		{
			name: "valid JSON during wrap-up",
			schema: reportSchema,
			reply: '{"summary":"Found the route."}',
			structured: { status: "valid", data: { summary: "Found the route." } },
		},
		{
			name: "JSON with a field of the wrong type",
			schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
			reply: '{"summary":42}',
			error: "Final report did not match the requested output schema.",
			structured: { status: "invalid" },
		},
		{
			name: "an empty plain-text report",
			schema: undefined,
			reply: "",
			error: "SYSTEM WARNING: Subagent ended without a final message.",
		},
	])(
		"a scan wake turn delivers $name to its parent",
		async ({ schema, reply, error, structured, deliveredOnSixth }) => {
			const id = "WakeStructuredBudgetScan";
			const manager = new AsyncJobManager({});
			const delivered: Array<{ text: string; structured: unknown }> = [];
			manager.registerDeliverySink("Parent", (_jobId, text, job) => {
				delivered.push({ text, structured: job?.structured });
			});
			try {
				const fake = scoutSession(handle => handle.say(assistantText(reply)));
				Object.assign(fake.session, { asyncJobManager: manager });
				AgentRegistry.global().register({
					id: "Parent",
					displayName: "Parent",
					kind: "sub",
					session: null,
					status: "idle",
				});
				AgentRegistry.global().register({
					id: "PeerAgent",
					displayName: "PeerAgent",
					kind: "sub",
					session: null,
					status: "idle",
				});
				AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					parentId: "Parent",
					session: fake.session,
					status: "running",
				});
				attachIrcWakeTurnMonitor(fake.session, {
					id,
					agent: scanAgent,
					outputSchema: schema,
					softRequestBudget: 4,
					softRequestBudgetNotice: false,
					reportOnlyOnBudgetStop: true,
				});
				const finishTurn = fake.wakeObserver()?.([
					ircRecord("Parent", "scan the routes", "msg-parent"),
					ircRecord("PeerAgent", "scan the routes", "msg-peer"),
				]);
				if (!finishTurn) throw new Error("wake turn was not observed");

				for (let i = 1; i < 6; i++) scanRequest(fake, i);
				if (deliveredOnSixth) fake.say(assistantText(reply));
				else scanRequest(fake, 6);
				expect(fake.aborts).toBe(1);

				// The parent receives the turn through its wake job; the peer through the relay.
				const relay = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
				await finishTurn(undefined);
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 1000 });

				expect(fake.prompts).toHaveLength(deliveredOnSixth ? 0 : 1);
				expect(manager.getJob(id)?.status).toBe(error ? "failed" : "completed");
				expect(delivered).toEqual([
					{
						text: expect.stringContaining(error ?? "Found the route."),
						structured: structured ? expect.objectContaining(structured) : undefined,
					},
				]);
				const body = (await relay)?.body ?? "";
				if (error) expect(body).toMatch(/^Wake turn failed: /);
				expect(body).toContain(error ?? "Found the route.");
			} finally {
				await manager.dispose({ timeoutMs: 1000 });
			}
		},
	);
});

describe("resolveSoftRequestBudget", () => {
	it.each([
		// [agent, configured budget, per-agent entries, resolved]
		["scout", 20, undefined, 20], // a configured budget lowers a bundled ceiling
		["sonic", 200, undefined, 100], // the bundled ceiling caps a higher configured budget
		["task", 20, undefined, 20], // no bundled entry: the configured budget
		["scout", 0, undefined, 0], // 0 stays disabled
		["scan", 200, { scan: 8 }, 8], // the scan ceiling can be explicitly raised
		["scan", 200, { scan: 0 }, 0], // or disabled without changing other agents
		["scout", -5, undefined, 0], // negative budgets normalize to 0
		["scout", 20.9, undefined, 20], // fractional budgets truncate
		["lead", 200, { lead: 400 }, 400], // an agent entry beats the configured budget
		["scout", 200, { scout: 150 }, 150], // an agent entry beats the bundled ceiling
		["scout", 200, { lead: 400 }, 100], // agents without an entry keep bundled ceilings
		["task", 200, { lead: 0 }, 200], // an entry of 0 disables only that agent
		["lead", 200, { lead: 0 }, 0],
		["lead", 0, { lead: 400 }, 400], // an entry applies when the configured budget is disabled
		["task", 0, { lead: 400 }, 0],
	] as Array<[string, number, Record<string, number> | undefined, number]>)(
		"%s with budget %p and entries %j resolves to %p",
		(agent, configured, agentBudgets, expected) => {
			expect(resolveSoftRequestBudget(agent, configured, agentBudgets)).toBe(expected);
		},
	);
});

describe("task.agentSoftRequestBudget", () => {
	it("rejects entries that are not non-negative integer request counts", () => {
		for (const budget of [-1, 1.5, "400", [400]]) {
			expect(() => Settings.isolated({ "task.agentSoftRequestBudget": { lead: budget } })).toThrow(
				"Invalid task.agentSoftRequestBudget.lead",
			);
		}
		expect(() => Settings.isolated({ "task.agentSoftRequestBudget": [400] })).toThrow(
			"Invalid task.agentSoftRequestBudget:",
		);
	});

	it("lets a higher settings layer clear a lower layer's entry with null", async () => {
		using tempDir = TempDir.createSync("pi-agent-budget-");
		const agentDir = path.join(tempDir.path(), "agent");
		const overlay = path.join(tempDir.path(), "overlay.yml");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ task: { agentSoftRequestBudget: { scout: 150, lead: 400 } } }),
		);
		await Bun.write(overlay, JSON.stringify({ task: { agentSoftRequestBudget: { scout: null } } }));

		// Ambient overlays would join the layers under test.
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;
		try {
			const settings = await Settings.loadReadOnly({ agentDir, cwd: tempDir.path(), configFiles: [overlay] });
			const agentBudgets = cfgTaskAgentSoftRequestBudget.get(settings);
			expect(resolveSoftRequestBudget("scout", 200, agentBudgets)).toBe(100);
			expect(resolveSoftRequestBudget("lead", 200, agentBudgets)).toBe(400);
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});
});
