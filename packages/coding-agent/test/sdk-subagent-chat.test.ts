import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, UserMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { REQUEST_SIZE_EXCEEDED } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { createSessionCommands } from "@oh-my-pi/pi-coding-agent/sdk-commands";
import { type AgentSession, CollabReplicaTurnError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { computeSessionContextBreakdown } from "@oh-my-pi/pi-coding-agent/session/context-usage-runtime";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { type SubagentEventPayload, TASK_SUBAGENT_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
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
			expect(resumed.getContextUsage()?.contextWindow).toBe(30_000);
			expect(userTurns(resumed, true)).toEqual([steer, remember, recall]);
			expect(userTurns(session)).toEqual([delegate]);
		} finally {
			releaseFirstStep.resolve();
			await spawn.catch(() => {});
			stopReading();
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

	it("reduces inline images only on local HTTP overflow and restores quality for the next prompt", async () => {
		const pixels = new Uint8Array(300 * 300 * 3);
		let seed = 7;
		for (let i = 0; i < pixels.length; i++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			pixels[i] = seed >>> 24;
		}
		const data = encodeRawPng(pixels, 300, 300, 3).toBase64();
		const image = { type: "image", mimeType: "image/png", data } as const;
		const lengths: number[] = [];
		const model = createMockModel({
			handler(context) {
				const latest = context.messages.findLast(message => message.role === "user");
				const part = Array.isArray(latest?.content)
					? latest.content.find(block => block.type === "image")
					: undefined;
				lengths.push(part ? `data:${part.mimeType};base64,${part.data}`.length : 0);
				if (lengths.length === 1)
					return { stopReason: "error", errorMessage: "403", responseStatus: 403, responseHeaders: {} };
				if (lengths.length <= 5)
					return { stopReason: "error", errorMessage: `${REQUEST_SIZE_EXCEEDED} 30000 bytes` };
				return { content: ["Inspected."] };
			},
		});
		model.input.push("image");
		const options = quietOptions({ "retry.baseDelayMs": 1, "images.noAutoResize": true });
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, model, toolNames: [], customSystemPrompt: "Read the image." });
		await session.prompt("Inspect.", { images: [image] });
		await session.prompt("Inspect again.", { images: [image] });
		expect(lengths).toHaveLength(7);
		expect(lengths[0]).toBeGreaterThan(50_000);
		expect(lengths[0]).toBeLessThan(100_000);
		expect(lengths[1]).toBe(lengths[0]);
		for (const [i, cap] of [50_000, 25_000, 12_500].entries()) {
			expect(lengths[i + 2]).toBeGreaterThan(0);
			expect(lengths[i + 2]).toBeLessThan(cap);
		}
		expect(lengths[5]).toBe(lengths[4]);
		expect(lengths[6]).toBe(lengths[0]);
		expect(image.data).toBe(data);
	});

	it("shrinks only the bounded HTTP request before dispatch, retaining the local transcript", async () => {
		const model = buildModel({
			id: "byte-limit",
			name: "Byte limit",
			api: "openai-completions",
			provider: "byte-test",
			baseUrl: "https://byte-test.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		kit.authStorage.keys.setRuntime(model.provider, "test-key");
		const bodies = captureFetchBodies(undefined, { url: model.baseUrl });
		const log = " service log".repeat(7000);
		for (const cap of [70_000, undefined]) {
			const options = quietOptions({ "retry.baseDelayMs": 1 });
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
			expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
		}
		expect(bodies).toHaveLength(2);
		expect(Buffer.byteLength(bodies[0]!)).toBeLessThanOrEqual(70_000);
		expect(bodies[0]).toContain("Report the result.");
		expect(bodies[0]).not.toContain(log);
		expect(bodies[1]).toContain(log);
	});

	it("does not dispatch a request if the fixed rules exceed the cap, and remains cancellable", async () => {
		const model = createMockModel({ handler: { content: ["Unexpected request"] } });
		const options = quietOptions();
		options.settings.maxContext = 100;
		const session = await kit.start({ ...options, model, customSystemPrompt: "fixed rules ".repeat(500) });
		const waiting = Promise.withResolvers<string>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve(event.errorMessage);
		});
		const turn = session.prompt("Keep the fixed rules.");
		const reason = await Promise.race([waiting.promise, turn.then(() => "stopped")]);
		await session.abort();
		await turn;
		expect(reason).toContain("--max-context");
		expect(model.calls).toHaveLength(0);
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
				if (requests.length === 1)
					return { stopReason: "error", errorMessage: "403", responseStatus: 403, responseHeaders: {} };
				return { content: ["Grouped by module."] };
			},
		});
		const options = quietOptions({ "retry.baseDelayMs": 1 });
		options.settings.maxContext = 30_000;
		const session = await kit.start({ ...options, sessionManager, model });
		await session.prompt("选 A");
		expect(requests).toHaveLength(2);
		const retried = JSON.stringify(requests[1]?.messages);
		expect(retried.length).toBeLessThan(JSON.stringify(requests[0]?.messages).length);
		for (const text of [goal, question, "选 A"]) expect(retried).toContain(text);
		expect(retried).not.toContain(log);
		expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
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
