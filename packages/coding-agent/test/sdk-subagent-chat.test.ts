import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, UserMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import { createSessionCommands } from "@oh-my-pi/pi-coding-agent/sdk-commands";
import { type AgentSession, CollabReplicaTurnError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { compressMessages } from "@oh-my-pi/pi-coding-agent/session/compress-role";
import { computeSessionContextBreakdown } from "@oh-my-pi/pi-coding-agent/session/context-usage-runtime";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { type SubagentEventPayload, TASK_SUBAGENT_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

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

function watchReplies(bus: CreateAgentSessionResult["subagentEventBus"], childId: string) {
	if (!bus) throw new Error("Expected the SDK's subagent event bus");
	const replies: string[] = [];
	const stop = bus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
		const { id, event } = data as SubagentEventPayload;
		if (id !== childId || event.type !== "message_end" || event.message.role !== "assistant") return;
		const text = textOf(event.message);
		if (text) replies.push(text);
	});
	return { replies, stop };
}

function quietOptions(
	settings: Readonly<Record<string, unknown>> = {},
): Partial<CreateAgentSessionOptions> & { settings: Settings } {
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
			contextWindow: 128_000,
			maxTokens: 4_096,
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
		const capped = quietOptions();
		capped.settings.maxContext = 30_000;
		const { session, subagentEventBus } = await kit.create({
			...capped,
			model: parentModel,
			toolNames: ["task"],
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});
		const { replies, stop } = watchReplies(subagentEventBus, CHILD);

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
			expect(resumed.getContextUsage()?.contextWindow).toBe(30_000);
			expect(userTurns(resumed, true)).toEqual([steer, remember, recall]);
			expect(userTurns(session)).toEqual([delegate]);
		} finally {
			releaseFirstStep.resolve();
			await spawn.catch(() => {});
			stop();
		}

		const rootFile = session.sessionFile!;
		await session.dispose();
		const resumedRoot = await kit.start({
			...quietOptions(),
			model: parentModel,
			sessionManager: await SessionManager.open(rootFile),
		});
		expect(resumedRoot.getContextUsage()?.contextWindow).toBe(parentModel.contextWindow);
		expect(userTurns(resumedRoot)).toEqual([delegate]);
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

	it("inherits the launch cap through an explicit nested model without narrowing an ordinary peer", async () => {
		const leafName = "ContextLeaf";
		const leafModel = createMockModel({
			id: "sdk-context-leaf",
			contextWindow: 128_000,
			maxTokens: 4_096,
			handler: { content: ["Found the evidence."] },
		});
		const leafSelector = `mock/${leafModel.id}`;
		const middleModel = createMockModel({
			id: "sdk-context-middle",
			contextWindow: 16_000,
			maxTokens: 4_096,
			handler(context) {
				if (
					!context.tools?.some(tool => tool.name === "task") ||
					context.messages.some(message => message.role === "toolResult" && message.toolName === "task")
				) {
					return { content: ["Checked the evidence."] };
				}
				return {
					content: [
						{
							type: "toolCall",
							name: "task",
							arguments: {
								name: leafName,
								agent: "inspector",
								model: leafSelector,
								task: "Locate the evidence.",
								solutionSpace: "Report the evidence without editing files.",
							},
						},
					],
				};
			},
		});
		const models = [middleModel, leafModel];
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue(models);
		vi.spyOn(kit.modelRegistry, "getAll").mockReturnValue(models);
		const findModel = kit.modelRegistry.find.bind(kit.modelRegistry);
		vi.spyOn(kit.modelRegistry, "find").mockImplementation((provider, id) =>
			provider === "mock" ? models.find(model => model.id === id) : findModel(provider, id),
		);
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "coordinator",
					description: "Delegate evidence collection",
					systemPrompt: "Delegate the evidence check to the inspector.",
					source: "bundled",
					model: [`mock/${middleModel.id}`],
					tools: ["task"],
					spawns: ["inspector"],
					blocking: true,
					memory: false,
				},
				{
					name: "inspector",
					description: "Inspect evidence",
					systemPrompt: "Return the evidence.",
					source: "bundled",
					model: [`mock/${middleModel.id}`],
					tools: ["read"],
					blocking: true,
					memory: false,
				},
			],
			projectAgentsDir: null,
		});
		const startRoot = (id: string, cap?: number) => {
			const options = quietOptions({
				"task.maxRecursionDepth": 2,
				"task.perCallModel": "on",
				modelRoles: { review: leafSelector },
			});
			if (cap !== undefined) options.settings.maxContext = cap;
			return kit.start({
				...options,
				toolNames: ["task"],
				sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
				model: createMockModel({
					id,
					contextWindow: 128_000,
					maxTokens: 4_096,
					responses: [
						{
							content: [
								{
									type: "toolCall",
									name: "task",
									arguments: {
										name: CHILD,
										agent: "coordinator",
										task: "Coordinate inspection of the evidence.",
										solutionSpace: "Use the inspector to collect evidence.",
									},
								},
							],
						},
					],
					handler: { content: ["Inspection completed."] },
				}),
			});
		};
		const capped = await startRoot("sdk-context-capped", 30_000);
		const ordinary = await startRoot("sdk-context-ordinary");
		await Promise.all([capped.prompt("Check the capped fixture."), ordinary.prompt("Check the ordinary fixture.")]);

		for (const [root, outerWindow] of [
			[capped, 30_000],
			[ordinary, 128_000],
		] as const) {
			const windows = new Map<string, number | undefined>();
			for (const ref of AgentRegistry.global().list()) {
				if (ref.kind !== "sub" || ref.history?.rootSessionId !== root.sessionManager.getSessionId()) continue;
				const worker = ref.session;
				if (!worker || !isLocalAgentSession(worker) || !worker.model) continue;
				windows.set(worker.model.id, worker.getContextUsage()?.contextWindow);
			}
			expect(root.getContextUsage()?.contextWindow).toBe(outerWindow);
			expect(windows).toEqual(
				new Map([
					[middleModel.id, 16_000],
					[leafModel.id, outerWindow],
				]),
			);
		}
	});

	it("resumes a cut-off answer above the fixed-context recovery band without losing its ending", async () => {
		const requests: Context[] = [];
		const model = createMockModel({
			contextWindow: 128_000,
			handler(context) {
				requests.push(context);
				if (requests.length === 1) return { content: ["The outstanding balance is"], stopReason: "length" };
				return { content: ["42 dollars."] };
			},
		});
		const options = quietOptions({ "compaction.enabled": true, "compaction.asyncEnabled": false });
		options.settings.maxContext = 30_000;
		const session = await kit.start({
			...options,
			model,
			toolNames: [],
			customSystemPrompt: " rule".repeat(20_000),
		});
		await session.prompt("Report the outstanding balance.");
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1]?.messages)).toContain("The outstanding balance is");
		expect(session.messages.filter(m => m.role === "assistant").map(textOf)).toEqual([
			"The outstanding balance is",
			"42 dollars.",
		]);
	});

	it("uses an isolated role for oversized HTTP history, remembers its summary, and preserves unbounded uploads", async () => {
		const model = buildModel({
			id: "byte-limit",
			name: "Byte limit",
			api: "openai-completions",
			provider: "byte-test",
			baseUrl: "https://byte-test.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const compressor = createMockModel({
			id: "log-summary",
			handler: { content: ["Log finding: port 8081 is closed."] },
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
		kit.authStorage.keys.setRuntime(model.provider, "test-key");
		const bodies = captureFetchBodies(undefined, { url: model.baseUrl });
		const log = " service log".repeat(10_000);
		for (const cap of [200_000, undefined]) {
			const options = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			options.settings.maxContext = cap;
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			sessionManager.appendMessage({ role: "user", content: "Inspect logs", timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage(log));
			const session = await kit.start({
				...options,
				model,
				sessionManager,
				customSystemPrompt: "Check the log.",
				toolNames: [],
			});
			await session.prompt("Report the result.");
			if (cap) {
				session.freshSession();
				await session.prompt("And the port?");
			}
			expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
		}
		expect(compressor.calls).toHaveLength(1);
		expect(JSON.stringify(compressor.calls[0]!.context)).toContain(log);
		expect(bodies).toHaveLength(3);
		for (const body of bodies.slice(0, 2)) {
			expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
			expect(body).toContain("port 8081 is closed");
			expect(body).toContain("Report the result.");
			expect(body).not.toContain(log);
		}
		expect(bodies[2]).toContain(log);
	});

	it.each([
		{ cap: 4_000, logCopies: 3_500, sameOrigin: true, label: "same gateway's token limit" },
		{ cap: 100_000, logCopies: 12_000, sameOrigin: true, label: "same gateway's byte limit" },
		{ cap: 4_000, logCopies: 12_000, sameOrigin: false, label: "independent gateway's own window" },
	])("fits role summary uploads to the $label", async ({ cap, logCopies, sameOrigin }) => {
		const model = buildModel({
			id: "chat",
			name: "Chat",
			api: "openai-completions",
			provider: "summary-gateway",
			baseUrl: "https://summary-gateway.invalid/chat",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const compressor = {
			...model,
			id: "summary",
			baseUrl: sameOrigin ? "https://summary-gateway.invalid/summary" : "https://independent-summary.invalid/v1",
		};
		kit.authStorage.keys.setRuntime(model.provider, "test-key");
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
		const options = quietOptions({ modelRoles: { compress: `${compressor.provider}/${compressor.id}` } });
		options.settings.maxContext = cap;
		const session = await kit.start({ ...options, model });
		const bodies = captureFetchBodies(undefined, { url: compressor.baseUrl });
		const text = `FIRST-FINDING ${" server evidence".repeat(logCopies)} LAST-FINDING`;

		expect(await compressMessages(session, [{ role: "user", content: text, timestamp: Date.now() }])).toBe("ok");
		expect(bodies[0]).toContain("FIRST-FINDING");
		expect(bodies.at(-1)).toContain("LAST-FINDING");
		if (sameOrigin) {
			expect(bodies.length).toBeGreaterThan(1);
			for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
		} else {
			expect(bodies).toHaveLength(1);
			expect(bodies[0]).toContain(text);
			expect(Buffer.byteLength(bodies[0]!)).toBeGreaterThan(100_000);
		}
	});

	it("prepares a handoff from over-window history without losing the goal, decision or focus", async () => {
		const model = createMockModel({
			contextWindow: 128_000,
			handler: { content: ["## Goal\nFinish the route inventory."] },
		});
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const log = " sprawling log".repeat(30_000);
		sessionManager.appendMessage({ role: "user", content: "Inventory public routes.", timestamp: Date.now() });
		sessionManager.appendMessage(createAssistantMessage(log));
		sessionManager.appendMessage(createAssistantMessage("Keep route A or B?"));
		sessionManager.appendMessage({ role: "user", content: "Keep route A.", timestamp: Date.now() });
		const options = quietOptions();
		options.settings.maxContext = 8_000;
		const session = await kit.start({ ...options, model, sessionManager, toolNames: [] });

		const result = await session.compact("Prioritize health routes.", { mode: "handoff" });
		expect(result.summary).toContain("Finish the route inventory.");
		const request = JSON.stringify(model.calls[0]!.context.messages);
		for (const text of [
			"Inventory public routes.",
			"Keep route A or B?",
			"Keep route A.",
			"Prioritize health routes.",
		])
			expect(request).toContain(text);
		expect(request).not.toContain(log);
		expect(
			sessionManager
				.getEntries()
				.some(
					entry => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message) === log,
				),
		).toBe(true);
	});

	it("stops instead of retrying when the fixed rules exceed the cap", async () => {
		const model = createMockModel({ handler: { content: ["Unexpected request"] } });
		const options = quietOptions();
		options.settings.maxContext = 100;
		const session = await kit.start({ ...options, model, customSystemPrompt: "fixed rules ".repeat(500) });
		const retries: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retries.push(event.errorMessage);
				session.abortRetry();
			}
		});
		await session.prompt("Keep the fixed rules.");
		await session.waitForIdle();
		expect(retries).toEqual([]);
		expect(session.messages.findLast(message => message.role === "assistant")).toMatchObject({
			stopReason: "error",
			errorMessage: "--max-context: not enough room for instructions, tools and a reply",
		});
		expect(model.calls).toHaveLength(0);
	});

	it.each([
		"start",
		"saved",
		"failed",
		"switching",
		"shake fallback",
		"shake retry",
		"smolscan fallback",
		"committing",
		"rescue",
	])("does not restart when compaction is cancelled at %s", async stage => {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const shake = stage === "shake fallback" || stage === "shake retry";
		const smolscan = stage === "smolscan fallback";
		if (stage === "shake retry") {
			sessionManager.appendMessage({ role: "user", content: "Read the raw evidence.", timestamp: Date.now() });
			sessionManager.appendMessage({
				...createAssistantMessage(""),
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "evidence", name: "bash", arguments: { command: "cat evidence.txt" } }],
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "evidence",
				toolName: "bash",
				content: [{ type: "text", text: " raw evidence".repeat(1_000) }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		for (let i = 0; i < 8; i++) {
			sessionManager.appendMessage({ role: "user", content: `Inspect service ${i}.`, timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage(" observed event".repeat(128)));
		}
		let mainRequests = 0;
		const model = createMockModel({
			contextWindow: 128_000,
			handler(context) {
				if (!context.tools?.length) {
					return stage === "failed" || stage === "switching"
						? { stopReason: "error", errorMessage: "HTTP 403 Forbidden" }
						: { content: ["Eight services were inspected."] };
				}
				if (++mainRequests > 1) return { content: ["Done."] };
				return {
					stopReason: "error",
					errorMessage: "413 maximum context length is 30000 tokens",
					responseStatus: 413,
				};
			},
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
		const options = quietOptions({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.idleEnabled": false,
			"compaction.methodOrder": shake
				? ["shake", "soft"]
				: smolscan
					? ["smolscan", "soft"]
					: stage === "switching"
						? ["soft", "shake"]
						: ["soft"],
			"compaction.keepRecentTokens": 512,
			"retry.baseDelayMs": 1,
		});
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, model, sessionManager });
		if (stage === "shake retry") {
			const elide = session.shake.bind(session);
			vi.spyOn(session, "shake").mockImplementation((mode, options) =>
				elide(
					mode,
					options?.config && mainRequests > 0
						? { ...options, config: { ...options.config, protectTokens: 0, minSavings: 0 } }
						: options,
				),
			);
		}
		const started: string[] = [];
		const finished: string[] = [];
		let cancelled = false;
		if (stage === "committing" || stage === "rescue") {
			const getContextUsage = session.getContextUsage.bind(session);
			vi.spyOn(session, "getContextUsage").mockImplementation(options =>
				sessionManager.getLatestCompaction()
					? { tokens: 40_000, contextWindow: 30_000, percent: 133 }
					: getContextUsage(options),
			);
			if (stage === "committing") {
				const save = sessionManager.appendCompaction.bind(sessionManager);
				vi.spyOn(sessionManager, "appendCompaction").mockImplementation((...args) => {
					const id = save(...args);
					cancelled = true;
					session.abortCompaction();
					return id;
				});
			} else {
				const elide = session.shake.bind(session);
				vi.spyOn(session, "shake").mockImplementation((mode, options) => {
					if (sessionManager.getLatestCompaction()) {
						cancelled = true;
						session.abortCompaction();
					}
					return elide(mode, options);
				});
			}
		}
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") started.push(event.action);
			if (event.type === "auto_compaction_end") finished.push(event.errorMessage ?? event.action);
			if (
				(stage === "start" && event.type === "auto_compaction_start") ||
				(event.type === "auto_compaction_end" &&
					((stage === "saved" && event.result) ||
						(stage === "failed" && event.errorMessage) ||
						(stage === "switching" && event.errorMessage?.includes("next preferred compaction method")) ||
						(stage === "shake fallback" && event.action === "shake" && event.errorMessage) ||
						(stage === "shake retry" && event.action === "shake" && event.willRetry) ||
						(smolscan && event.action === "smolscan" && event.errorMessage)))
			) {
				cancelled = true;
				session.abortCompaction();
			}
		});

		await session.prompt("Report the recent incidents.");
		await session.waitForIdle();
		expect(cancelled, `Compaction outcomes: ${finished.join("; ")}`).toBe(true);
		expect(mainRequests).toBe(1);
		expect(started).toEqual([shake ? "shake" : smolscan ? "smolscan" : "context-full"]);
		const saved = sessionManager.getLatestCompaction();
		if (stage === "saved" || stage === "committing" || stage === "rescue") {
			expect(saved?.summary).toContain("Eight services were inspected.");
			expect(saved?.warning).toBeUndefined();
		} else {
			expect(saved).toBeNull();
		}

		if (stage === "shake retry") {
			expect(JSON.stringify(sessionManager.getModelBranch())).not.toContain(" raw evidence".repeat(1_000));
		}
		await session.prompt("Try again now.");
		expect(mainRequests).toBe(2);
	});

	it("uses local history after a failed automatic summary and does not repeat a delivered answer", async () => {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const question = "Keep route A or B?";
		const goal = "Track public routes";
		sessionManager.appendMessage({ role: "user", content: goal, timestamp: Date.now() });
		for (const service of ["gateway", "app", "store"]) {
			sessionManager.appendMessage(createAssistantMessage(`${service}: ${" server evidence".repeat(5_000)}`));
			sessionManager.appendMessage({ role: "user", content: `Check ${service}.`, timestamp: Date.now() });
		}
		sessionManager.appendMessage(createAssistantMessage("Done."));
		sessionManager.appendMessage({ role: "user", content: "Show the options.", timestamp: Date.now() });
		sessionManager.appendMessage(createAssistantMessage(question));
		const summaries: Context[] = [];
		const answers: Context[] = [];
		const model = createMockModel({
			handler(context) {
				if (context.tools?.length) {
					answers.push(context);
					return { content: ["Route A."] };
				}
				summaries.push(context);
				return { stopReason: "error", errorMessage: "HTTP 403 Forbidden" };
			},
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
		const options = quietOptions({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 512,
			"retry.baseDelayMs": 1,
		});
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, model, sessionManager });
		const failures: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.errorMessage) failures.push(event.errorMessage);
		});
		await session.prompt("选 A");
		await session.waitForIdle();
		expect(summaries.some(context => JSON.stringify(context.messages).includes("server evidence"))).toBe(true);
		expect(failures.length).toBeGreaterThan(0);
		expect(answers).toHaveLength(1);
		const answer = JSON.stringify(answers[0]?.messages);
		for (const text of [goal, question, "选 A"]) expect(answer).toContain(text);
		expect(answer.match(/server evidence/g)?.length ?? 0).toBeLessThan(15_000);
	});

	it("shrinks rejected requests without losing a choice, its question, or the original transcript", async () => {
		const goal = "Produce the route inventory";
		const question = "A: group by module or B: by date?";
		const secondLog = Array.from({ length: 240 }, (_, i) => `GET /routes/${i}`).join("\n");
		const log = " service log".repeat(7_000);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		sessionManager.appendMessage({ role: "user", content: goal, timestamp: Date.now() });
		sessionManager.appendMessage(createAssistantMessage(log));
		sessionManager.appendMessage({ role: "user", content: "What are the choices?", timestamp: Date.now() });
		sessionManager.appendMessage(createAssistantMessage(question));
		const requests: Context[] = [];
		const model = createMockModel({
			handler(context) {
				requests.push(context);
				if (requests.length === 1 || requests.length === 3)
					return { stopReason: "error", errorMessage: "403", responseStatus: 403, responseHeaders: {} };
				return {
					content: [
						requests.length === 2
							? `Grouped by module.\n${secondLog}\nAll routes listed.`
							: "Inventory complete.",
					],
				};
			},
		});
		const options = quietOptions({ "retry.baseDelayMs": 1 });
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, sessionManager, model });
		const attempts: number[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") attempts.push(event.attempt);
		});
		await session.prompt("选 A");
		expect(requests).toHaveLength(2);
		const retried = JSON.stringify(requests[1]?.messages);
		expect(retried.length).toBeLessThan(JSON.stringify(requests[0]?.messages).length);
		for (const text of [goal, question, "选 A"]) expect(retried).toContain(text);
		expect(retried).not.toContain(log);
		await session.prompt("Continue the inventory.");
		const next = requests[2]!.messages;
		const accepted = requests[1]!.messages;
		expect(next.slice(0, accepted.length)).toEqual(accepted);
		expect(JSON.stringify(next.slice(accepted.length))).toContain("Grouped by module.");
		expect(JSON.stringify(next)).toContain("Continue the inventory.");
		expect(JSON.stringify(next)).not.toContain(log);
		expect(attempts).toEqual([1, 1]);
		const reduced = requests[3]!.messages;
		expect(JSON.stringify(next)).toContain("GET /routes/239");
		expect(JSON.stringify(reduced)).not.toContain("GET /routes/239");
		expect(JSON.stringify(reduced)).not.toContain(log);
		expect(reduced.filter(m => m.role === "developer")).toHaveLength(
			accepted.filter(m => m.role === "developer").length,
		);
		await session.prompt("Publish the result.");
		expect(requests[4]!.messages.slice(0, reduced.length)).toEqual(reduced);
		expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
		await session.resetSessionContext();
		await session.prompt("Fresh request.");
		expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain(goal);
	});

	it("budgets conversation and summary payloads against the effective window after switching models", async () => {
		const requests: { context: Context; outputTokens: number }[] = [];
		const outputLimit = 4_096;
		const large = createMockModel({
			id: "sdk-capped-dialogue",
			contextWindow: 128_000,
			maxTokens: outputLimit,
			handler(context, options) {
				requests.push({ context, outputTokens: options?.maxTokens ?? outputLimit });
				return { content: ["The route is /health."] };
			},
		});
		const small = createMockModel({
			id: "sdk-small-dialogue",
			contextWindow: 16_000,
			maxTokens: 4_096,
			handler: { content: ["Small window."] },
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([large, small]);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		for (const section of ["server log", "proxy log", "client log"]) {
			sessionManager.appendMessage({
				role: "user",
				content: `${section}: ${" log".repeat(12_000)}`,
				timestamp: Date.now(),
			});
			sessionManager.appendMessage(createAssistantMessage("Recorded."));
		}
		sessionManager.appendMessage({ role: "user", content: "The key route is /health.", timestamp: Date.now() });
		sessionManager.appendMessage(createAssistantMessage("Noted."));
		const options = quietOptions({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 512,
		});
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, model: large, sessionManager });

		expect(computeSessionContextBreakdown(session)).toMatchObject({ contextWindow: 30_000, thresholdTokens: 24_000 });
		await session.setModel(small);
		expect(computeSessionContextBreakdown(session)).toMatchObject({ contextWindow: 16_000, thresholdTokens: 12_800 });
		await session.setModel(large);
		expect(session.getContextUsage()?.contextWindow).toBe(30_000);
		await session.compact();
		expect(requests.length).toBeGreaterThan(0);
		expect(requests.every(({ context }) => !context.tools?.length)).toBe(true);

		await session.prompt(`What is the key route? ${" log".repeat(30_000)}`);
		const dialogue = requests.find(({ context }) => context.tools?.some(tool => tool.name === "read"));
		expect(JSON.stringify(dialogue?.context.messages)).toContain("What is the key route?");
		for (const { context, outputTokens } of requests) {
			const messages = context.messages.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join(""),
			);
			const inputTokens = session.agent.tokenizer.countTokens(
				[...(context.systemPrompt ?? []), JSON.stringify(context.tools ?? []), ...messages],
				"strict",
			);
			expect(inputTokens + outputTokens).toBeLessThanOrEqual(30_000);
		}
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
		const { replies, stop } = watchReplies(subagentEventBus, id);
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
			stop();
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
		cap?: number;
	};

	it.each<DispatchCase>([
		{
			name: "--pi with omitted tools and a launch cap",
			expectedTools: ["bash", "edit", "read", "write"],
			shortPrompt: true,
			cap: 30_000,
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
		const options = quietOptions({
			"task.batch": true,
			"task.structured": testCase.structured ?? false,
			"tools.commands": false,
			...(testCase.editMode ? { "edit.mode": testCase.editMode } : {}),
		});
		if (testCase.cap !== undefined) options.settings.maxContext = testCase.cap;
		const session = await kit.start({
			...options,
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
		if (testCase.cap !== undefined) {
			const child = AgentRegistry.global().get(CHILD)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the PI child to remain addressable");
			expect(session.getContextUsage()?.contextWindow).toBe(testCase.cap);
			expect(child.getContextUsage()?.contextWindow).toBe(testCase.cap);
		}
		const toolNames = (request.tools ?? []).map(tool => tool.name).sort();
		if (testCase.expectedTools) {
			expect(toolNames).toEqual(testCase.expectedTools);
		} else {
			expect(toolNames).toEqual(expect.arrayContaining(["bash", "edit", "grep", "read", "write"]));
			expect(toolNames).not.toContain("yield");
		}
		const parentRequest = parentModel.calls.find(call => call.context.tools?.some(tool => tool.name === "task"));
		if (!parentRequest) throw new Error("Expected the delegation request to reach the parent model");
		for (const context of [parentRequest.context, request]) {
			const notices = context.systemPrompt?.filter(block =>
				/Context is limited.*read files in small batches/.test(block),
			);
			expect(notices).toHaveLength(testCase.cap === undefined ? 0 : 1);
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

	async function openChild(owner: AgentSession): Promise<AgentSession> {
		const child = await openRoot({
			agentId: CHILD,
			parentTaskPrefix: CHILD,
			taskDepth: 1,
			rootSessionId: owner.sessionManager.getSessionId(),
		});
		AgentRegistry.global().setStatus(CHILD, "idle", child);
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
			const original = await openChild(root);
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
			let other: AgentSession | undefined;
			try {
				expect(await Promise.race([waiting.promise.then(() => "waiting"), settled])).toBe("waiting");
				if (change === "foreign replacement" || change === "same-root replacement") {
					if (change === "foreign replacement") other = await openRoot({ agentId: "OtherRoot" });
					replacement = await openChild(other ?? root);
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
				for (const session of [root, original, other, replacement]) {
					if (session) expect(userTurns(session)).toEqual([]);
				}
			} finally {
				wake.resolve(original);
				await settled;
			}
		},
	);
});
