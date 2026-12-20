import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, UserMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { createSessionCommands } from "@oh-my-pi/pi-coding-agent/sdk-commands";
import { type AgentSession, CollabReplicaTurnError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { type SubagentEventPayload, TASK_SUBAGENT_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const MOCK_API_SOURCE = "test/sdk-subagent-chat";
const CHILD = "ChatWorker";
const REJECTED_PROMPT = "This message must reach no session.";

function textOf(message: UserMessage | AssistantMessage): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

function userTurns(session: AgentSession, userAuthoredOnly = false): string[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry =>
			entry.type === "message" &&
			entry.message.role === "user" &&
			(!userAuthoredOnly || entry.message.attribution === "user")
				? [textOf(entry.message)]
				: [],
		);
}

function quietOptions(settings: Readonly<Record<string, unknown>> = {}): Partial<CreateAgentSessionOptions> {
	return {
		bindProcessState: false,
		cacheWarming: "off",
		enableIrc: false,
		toolNames: ["read"],
		settings: Settings.isolated({
			"advisor.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"task.agentIdleTtlMs": 0,
			"task.batch": false,
			"task.completionProbe": false,
			"task.isolation.enabled": false,
			"task.steps": false,
			"task.structured": false,
			"task.workerThreads": 0,
			"todo.enabled": false,
			"todo.reminders": false,
			...settings,
		}),
	};
}

describe("SDK subagent chat", () => {
	let kit: LeanSessionKit;

	beforeEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
		kit = new LeanSessionKit("@pi-sdk-subagent-chat-", { keys: ["mock"] });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await kit[Symbol.asyncDispose]();
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			unregisterCustomApis(MOCK_API_SOURCE);
		}
	});

	it("steers at the next step and streams idle and parked replies from the same child", async () => {
		const delegate = "Delegate an inspection to ChatWorker.";
		const steer = "  While inspecting, report whether you received this steer.";
		const remember = "Remember the sample code amber-owl-42.";
		const recall = "What sample code did you last confirm?";
		const steeredReply = "Inspection finished with the steer.";
		const memoPrefix = "Confirmed sample code: ";
		const memo = `${memoPrefix}amber-owl-42.`;
		const recalled = "From my previous confirmation: amber-owl-42.";
		const inputFile = kit.dir.join("sample.txt");
		await Bun.write(inputFile, "SDK subagent chat sample\n");

		const childStarted = Promise.withResolvers<void>();
		const releaseFirstStep = Promise.withResolvers<void>();
		const steerSeenAtEachStep: boolean[] = [];
		const childModel = createMockModel({
			id: "sdk-chat-child",
			async handler(context) {
				if (!context.tools?.some(tool => tool.name === "read")) return { content: ["Side request"] };
				const userText = context.messages.findLast(message => message.role === "user");
				const text = userText ? textOf(userText) : "";
				if (text.includes(recall)) {
					const previous = context.messages
						.filter(message => message.role === "assistant")
						.map(textOf)
						.find(message => message.startsWith(memoPrefix));
					return {
						content: [
							previous
								? `From my previous confirmation: ${previous.slice(memoPrefix.length)}`
								: "No prior confirmation",
						],
					};
				}
				if (text.includes(remember)) return { content: [`${memoPrefix}${text.split("sample code ").at(-1)}`] };
				const hasSteer = text.includes(steer.trim());
				steerSeenAtEachStep.push(hasSteer);
				if (context.messages.some(message => message.role === "toolResult" && message.toolName === "read")) {
					return { content: [hasSteer ? steeredReply : "Inspection finished without the steer."] };
				}
				childStarted.resolve();
				await releaseFirstStep.promise;
				return { content: [{ type: "toolCall", name: "read", arguments: { path: inputFile } }] };
			},
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([childModel]);
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Inspect the sample file",
					systemPrompt: "You inspect a small test fixture.",
					source: "bundled",
					model: [`mock/${childModel.id}`],
					tools: ["read"],
					blocking: true,
					memory: false,
				},
			],
			projectAgentsDir: null,
		});
		let delegated = false;
		const parentModel = createMockModel({
			id: "sdk-chat-parent",
			handler(context: Context) {
				// A child result may reach the parent as a background delivery. Never spawn twice.
				if (delegated || !context.tools?.some(tool => tool.name === "task")) return { content: ["Noted."] };
				delegated = true;
				return {
					content: [
						{
							type: "toolCall",
							name: "task",
							arguments: {
								name: CHILD,
								agent: "task",
								task: "Inspect the sample file.",
								solutionSpace: "Read the sample and report what happened.",
							},
						},
					],
				};
			},
		});
		const { session, subagentEventBus } = await kit.create({
			...quietOptions(),
			model: parentModel,
			toolNames: ["task"],
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});
		const replies: string[] = [];
		if (!subagentEventBus) throw new Error("Expected the SDK's subagent event bus");
		const stopReading = subagentEventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
			const { id, event } = data as SubagentEventPayload;
			if (id !== CHILD || event.type !== "message_end" || event.message.role !== "assistant") return;
			const text = textOf(event.message);
			if (text) replies.push(text);
		});

		const spawn = session.prompt(delegate);
		try {
			expect(await Promise.race([childStarted.promise.then(() => "started"), spawn.then(() => "finished")])).toBe(
				"started",
			);
			expect(await session.promptSubagent(CHILD, steer)).toBe(true);
			expect(steerSeenAtEachStep).toEqual([false]);
			releaseFirstStep.resolve();
			await spawn;
			expect(steerSeenAtEachStep).toEqual([false, true]);
			expect(replies).toEqual([steeredReply]);

			const registry = AgentRegistry.global();
			const childRef = registry.get(CHILD);
			const child = childRef?.session;
			if (!childRef?.sessionFile || !child || !isLocalAgentSession(child)) {
				throw new Error("Expected a local SDK child with a durable transcript");
			}
			expect(childRef.status).toBe("idle");
			expect(await session.promptSubagent(CHILD, remember)).toBe(true);
			expect(replies).toEqual([steeredReply, memo]);
			expect(userTurns(child, true)).toEqual([steer, remember]);

			await AgentLifecycleManager.global().park(CHILD);
			expect(registry.get(CHILD)).toMatchObject({ status: "parked", session: null });
			session.setCollabReplica(true);
			await expect(session.promptSubagent(CHILD, REJECTED_PROMPT)).rejects.toThrow(CollabReplicaTurnError);
			expect(registry.get(CHILD)).toMatchObject({ status: "parked", session: null });
			session.setCollabReplica(false);
			expect(await session.promptSubagent(CHILD, recall)).toBe(true);
			expect(replies).toEqual([steeredReply, memo, recalled]);
			const resumed = registry.get(CHILD)?.session;
			if (!resumed || !isLocalAgentSession(resumed)) throw new Error("Expected the revived SDK child");
			expect(resumed).not.toBe(child);
			expect(userTurns(resumed, true)).toEqual([steer, remember, recall]);
			expect(userTurns(session)).toEqual([delegate]);
		} finally {
			releaseFirstStep.resolve();
			await spawn.catch(() => {});
			stopReading();
		}
	});

	it("starts same-name tasks in independent SDK sessions without redirecting follow-ups", async () => {
		const requests: string[] = [];
		const child = createMockModel({
			id: "same-name-child",
			handler(context) {
				const users = context.messages.filter(message => message.role === "user").map(textOf);
				requests.push(users.join("\n"));
				return { content: ["Done."] };
			},
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([child]);
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Inspect",
					systemPrompt: "Inspect.",
					source: "bundled",
					model: [`mock/${child.id}`],
					tools: ["read"],
					blocking: true,
					memory: false,
				},
			],
			projectAgentsDir: null,
		});
		const delegate = async (task: string) => {
			const model = createMockModel({
				id: `parent-${task}`,
				responses: [
					{
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: {
									name: CHILD,
									agent: "task",
									task,
									solutionSpace: "Inspect the sample.",
								},
							},
						],
					},
				],
				handler: { content: ["Noted."] },
			});
			const parent = await kit.start({
				...quietOptions(),
				model,
				toolNames: ["task"],
				sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
			});
			await parent.prompt(task);
			return parent;
		};
		const a = await delegate("InspectAlpha");
		const b = await delegate("InspectBeta");
		expect(requests).toEqual([expect.stringContaining("InspectAlpha"), expect.stringContaining("InspectBeta")]);
		await a.promptSubagent(CHILD, "Alpha follow-up");
		await b.promptSubagent(`${CHILD}-2`, "Beta follow-up");
		expect(requests.slice(2)).toEqual([
			expect.stringMatching(/InspectAlpha.*Alpha follow-up/s),
			expect.stringMatching(/InspectBeta.*Beta follow-up/s),
		]);
	});

	it("continues a real Team worker in the owning SDK's private registry context", async () => {
		const id = "TeamChatWorker";
		const assignment = "Remember the project code cobalt-41.";
		const question = "Which project code did I give you?";
		const initialReply = "I recorded the project code.";
		const answer = "You gave me cobalt-41.";
		const childModel = createMockModel({
			id: "sdk-team-child",
			handler(context) {
				const users = context.messages.filter(message => message.role === "user").map(textOf);
				if (users.at(-1)?.includes(question)) {
					return { content: [users.some(text => text.includes(assignment)) ? answer : "I forgot the code."] };
				}
				return { content: [initialReply] };
			},
		});
		const parentModel = createMockModel({
			id: "sdk-team-parent",
			responses: [
				{
					content: [
						{ type: "toolCall", name: "vibe_spawn", arguments: { cli: "good", name: id, prompt: assignment } },
					],
				},
				{ content: ["Delegated."] },
			],
			handler: { content: ["Noted."] },
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([parentModel, childModel]);
		const settings = quietOptions({ "task.agentModelOverrides": { task: `mock/${childModel.id}` } });
		const { session, subagentEventBus } = await kit.create({
			...settings,
			model: parentModel,
			agentRegistry: new AgentRegistry(),
			// Provider identity can differ from the session ledger's id; worker ownership follows the ledger.
			providerSessionId: "sdk-team-provider-session",
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});
		expect(session.sessionId).not.toBe(session.sessionManager.getSessionId());
		const other = await kit.start({ ...settings, model: parentModel, agentRegistry: new AgentRegistry() });
		await (await createSessionCommands(other)).submit("/team");
		const commands = await createSessionCommands(session);
		const replies: string[] = [];
		const stopReading = subagentEventBus!.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
			const payload = data as SubagentEventPayload;
			if (payload.id === id && payload.event.type === "message_end" && payload.event.message.role === "assistant") {
				const text = textOf(payload.event.message);
				if (text) replies.push(text);
			}
		});
		try {
			expect((await commands.submit("/team Assign the project code.")).agentInvoked).toBe(true);
			const firstTurn = session.asyncJobManager?.getJob(`${id}-t1`);
			if (!firstTurn) throw new Error("The Team worker's first turn was not started");
			await firstTurn.promise;
			expect(firstTurn.status).toBe("completed");
			expect(replies).toEqual([initialReply]);
			await expect(other.promptSubagent(id, REJECTED_PROMPT)).rejects.toThrow(/not available/);
			await AgentLifecycleManager.global().park(id);
			expect(AgentRegistry.global().get(id)).toMatchObject({ status: "parked", session: null });

			expect(await session.promptSubagent(id, question)).toBe(true);

			expect(replies).toEqual([initialReply, answer]);
			const resumed = AgentRegistry.global().get(id)?.session;
			if (!resumed || !isLocalAgentSession(resumed)) throw new Error("Expected the revived Team worker");
			expect(userTurns(resumed, true)).toEqual([question]);
			expect(userTurns(session)).toEqual(["Assign the project code."]);

			const teamFile = session.sessionFile!;
			expect(await session.newSession()).toBe(true);
			expect(await session.switchSession(teamFile, { keepModel: true })).toBe(true);
			expect(await session.promptSubagent(id, question)).toBe(true);
			expect(replies).toEqual([initialReply, answer, answer]);
		} finally {
			stopReading();
		}
	});

	type DispatchCase = {
		name: string;
		mode?: "normal" | "restricted";
		tools?: string[];
		expectedTools?: string[];
		shortPrompt?: true;
		editMode?: "none";
		structured?: true;
	};

	it.each<DispatchCase>([
		{
			name: "--pi with omitted tools",
			expectedTools: ["bash", "edit", "read", "write"],
			shortPrompt: true,
		},
		{ name: "--pi with explicit named tools", tools: ["grep"], expectedTools: ["grep"] },
		{ name: "--pi with explicit empty tools", tools: [], expectedTools: [] },
		{ name: "normal mode with omitted tools", mode: "normal" },
		{ name: "non-pi restricted mode with omitted tools", mode: "restricted", expectedTools: [] },
		{
			name: "--pi with editing disabled",
			editMode: "none",
			expectedTools: ["bash", "read", "write"],
			shortPrompt: true,
		},
		{
			name: "--pi with an explicit structured result",
			structured: true,
			expectedTools: ["bash", "edit", "read", "write", "yield"],
			shortPrompt: true,
		},
	])("dispatches the expected child request: $name", async testCase => {
		const assignment = "Report the fixture's status.";
		const sharedContext = "The fixture is an offline smoke sample.";
		const role = "You are the fixture inspector.";
		const parentPrompt = "This custom base is only for the parent.";
		const data = { status: "fixture is ready" };
		const childRequests: Context[] = [];
		const childModel = createMockModel({
			id: "sdk-dispatch-child",
			handler(context) {
				// The assignment ends the worker's user turn but is enclosed in the auxiliary label request.
				if (
					!context.messages.some(
						message => message.role === "user" && textOf(message).trimEnd().endsWith(assignment),
					)
				) {
					return { content: ["Fixture inspection"] };
				}
				childRequests.push(context);
				if (context.tools?.some(tool => tool.name === "yield")) {
					return { content: [{ type: "toolCall", name: "yield", arguments: { data } }] };
				}
				return { content: ["Fixture inspection complete."] };
			},
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([childModel]);
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Inspect the fixture",
					systemPrompt: role,
					source: "bundled",
					model: [`mock/${childModel.id}`],
					...(testCase.tools === undefined ? {} : { tools: testCase.tools }),
					blocking: true,
					memory: false,
				},
			],
			projectAgentsDir: null,
		});
		let delegated = false;
		const parentModel = createMockModel({
			id: "sdk-dispatch-parent",
			handler(context) {
				if (delegated || !context.tools?.some(tool => tool.name === "task")) return { content: ["Noted."] };
				delegated = true;
				return {
					content: [
						{
							type: "toolCall",
							name: "task",
							arguments: {
								context: sharedContext,
								tasks: [
									{
										name: CHILD,
										agent: "task",
										task: assignment,
										solutionSpace: "Report the status; do not change the fixture.",
										...(testCase.structured
											? {
													outputSchema: {
														type: "object",
														required: ["status"],
														properties: { status: { type: "string" } },
													},
													schemaMode: "strict",
												}
											: {}),
									},
								],
							},
						},
					],
				};
			},
		});
		const session = await kit.start({
			...quietOptions({
				"task.batch": true,
				"task.structured": testCase.structured ?? false,
				"tools.commands": false,
				...(testCase.editMode ? { "edit.mode": testCase.editMode } : {}),
			}),
			model: parentModel,
			customSystemPrompt: parentPrompt,
			toolNames: ["task"],
			restrictToolNames: testCase.mode !== "normal",
			...(testCase.mode === undefined ? { piMode: true } : {}),
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});
		await session.prompt("Delegate a fixture inspection.");

		const request = childRequests[0];
		if (!request) throw new Error("Expected the dispatched assignment to reach the child model");
		const toolNames = (request.tools ?? []).map(tool => tool.name).sort();
		if (testCase.expectedTools) {
			expect(toolNames).toEqual(testCase.expectedTools);
		} else {
			expect(toolNames).toEqual(expect.arrayContaining(["bash", "edit", "grep", "read", "write"]));
			expect(toolNames).not.toContain("yield");
		}
		const systemPrompt = request.systemPrompt?.join("\n");
		expect(systemPrompt).toContain(role);
		expect(systemPrompt).toContain(sharedContext);
		expect(systemPrompt).not.toContain(parentPrompt);
		const baseMarker = "You are a coding assistant in OMP.";
		if (testCase.shortPrompt) {
			expect(systemPrompt).toContain(baseMarker);
			expect(systemPrompt).not.toContain("`task`: delegate");
			expect(systemPrompt).not.toContain("`wait`: wait");
		} else {
			expect(systemPrompt).not.toContain(baseMarker);
		}

		const taskResult = session.agent.state.messages.findLast(
			message => message.role === "toolResult" && message.toolName === "task",
		);
		expect(taskResult).toMatchObject({ isError: false, details: { results: [{ exitCode: 0 }] } });
		if (testCase.structured) {
			expect(taskResult).toMatchObject({
				details: { results: [{ structuredOutput: { source: "caller", status: "valid", data } }] },
			});
		}
	});

	async function openRoot(options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const model = createMockModel({ id: "sdk-chat-fence", handler: { content: ["Received."] } });
		return kit.start({ ...quietOptions(), model, ...options });
	}

	async function openChild(owner: AgentSession, id = CHILD): Promise<AgentSession> {
		const child = await openRoot({
			agentId: id,
			parentTaskPrefix: id,
			taskDepth: 1,
			rootSessionId: owner.sessionManager.getSessionId(),
		});
		AgentRegistry.global().setStatus(id, "idle", child);
		return child;
	}

	it("rejects blank input and missing, starting, cancelled, read-only or unrecoverable children", async () => {
		const root = await openRoot();
		const child = await openChild(root);
		const registry = AgentRegistry.global();
		const rootSessionId = root.sessionManager.getSessionId();
		const lifecycle = AgentLifecycleManager.global();
		const ensureLive = vi.spyOn(lifecycle, "ensureLive");
		const registerDetached = (id: string, status: "running" | "aborted" | "parked") =>
			registry.register({ id, displayName: id, kind: "sub", session: null, status, history: { rootSessionId } });
		registerDetached("Starting", "running");
		registerDetached("Cancelled", "aborted");
		const parked = registerDetached("Unrecoverable", "parked");
		lifecycle.adopt(parked.id, { idleTtlMs: 0 }, parked);

		await expect(root.promptSubagent(CHILD, " \t\n ")).rejects.toThrow();
		for (const id of ["Missing", "Starting", "Cancelled", "Unrecoverable"]) {
			await expect(root.promptSubagent(id, REJECTED_PROMPT)).rejects.toThrow();
		}
		registry.setHistory(CHILD, { readOnly: true });
		await expect(root.promptSubagent(CHILD, REJECTED_PROMPT)).rejects.toThrow();
		// Unlike the ordinary lifecycle API, SDK chat must not start reopening an explicitly cancelled task.
		expect(ensureLive).not.toHaveBeenCalledWith("Cancelled");
		for (const session of [root, child]) expect(userTurns(session)).toEqual([]);
	});

	it("rejects a same-name child of another root before asking the lifecycle to wake it", async () => {
		const root = await openRoot();
		const other = await openRoot({ agentId: "OtherRoot" });
		const foreignChild = await openChild(other);
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive");

		await expect(root.promptSubagent(CHILD, REJECTED_PROMPT)).rejects.toThrow();
		expect(ensureLive).not.toHaveBeenCalled();
		for (const session of [root, other, foreignChild]) expect(userTurns(session)).toEqual([]);
	});

	it.each(["foreign replacement", "same-root replacement", "switch away and back", "close"] as const)(
		"does not deliver if the suspended lifecycle wait races with %s",
		async change => {
			const sessionDir = kit.dir.join("sessions");
			const root = await openRoot({ sessionManager: SessionManager.create(kit.dir.path(), sessionDir) });
			const other = await openRoot({ agentId: "OtherRoot" });
			const original = await openChild(root);
			const unrelated = await openChild(other, "OtherChild");
			const waiting = Promise.withResolvers<void>();
			const wake = Promise.withResolvers<AgentSession>();
			// Only control the lifecycle boundary: session changes, registry replacement, and delivery are real.
			vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(() => {
				waiting.resolve();
				return wake.promise;
			});
			const sent = root.promptSubagent(CHILD, REJECTED_PROMPT);
			const settled = sent.then(
				() => "accepted",
				() => "rejected",
			);
			let replacement: AgentSession | undefined;
			try {
				expect(await Promise.race([waiting.promise.then(() => "waiting"), settled])).toBe("waiting");
				if (change === "foreign replacement" || change === "same-root replacement") {
					replacement = await openChild(change === "foreign replacement" ? other : root);
				} else if (change === "switch away and back") {
					await root.sessionManager.ensureOnDisk();
					const originalFile = root.sessionFile!;
					const alternate = SessionManager.create(kit.dir.path(), sessionDir);
					await alternate.ensureOnDisk();
					const alternateFile = alternate.getSessionFile()!;
					await alternate.close();
					expect(await root.switchSession(alternateFile, { keepModel: true })).toBe(true);
					expect(userTurns(root)).toEqual([]);
					expect(await root.switchSession(originalFile, { keepModel: true })).toBe(true);
				} else {
					await root.dispose();
				}
				// Catch both sending to a stale old handle and accepting a new handle that matches the current row.
				wake.resolve(change === "same-root replacement" ? replacement! : original);
				await expect(sent).rejects.toThrow();
				for (const session of [root, other, original, unrelated]) expect(userTurns(session)).toEqual([]);
				if (replacement) expect(userTurns(replacement)).toEqual([]);
			} finally {
				wake.resolve(original);
				await settled;
			}
		},
	);
});
