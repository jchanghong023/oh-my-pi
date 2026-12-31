import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, UserMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { compressMessages } from "@oh-my-pi/pi-coding-agent/session/compress-role";
import { computeSessionContextBreakdown } from "@oh-my-pi/pi-coding-agent/session/context-usage-runtime";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	captureFetch,
	codexResponseEvents,
	createCodexTestToken,
	createCompletedCodexSse,
	createSseTestModel,
	sseResponse,
	toSse,
} from "../../ai/test/helpers/tai5";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";
import { IMAGE_ONE } from "./helpers/tcodingagen23";
import { toolCall, toolResult } from "./helpers/tcodingagen25";

const MOCK_API_SOURCE = "test/sdk-session-context";
const CHILD = "Inspector";

function textOf(message: UserMessage | AssistantMessage): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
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

describe("SDK session context and dispatch", () => {
	let kit: LeanSessionKit;

	beforeEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
		kit = new LeanSessionKit("@pi-sdk-session-context-", { keys: ["mock"] });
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

	it("starts same-name tasks in independent SDK sessions", async () => {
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
			return parent.sessionManager.getSessionId();
		};
		const a = await delegate("InspectAlpha");
		const b = await delegate("InspectBeta");
		expect(requests).toEqual([expect.stringContaining("InspectAlpha"), expect.stringContaining("InspectBeta")]);
		const registry = AgentRegistry.global();
		expect(registry.get(CHILD)?.history?.rootSessionId).toBe(a);
		expect(registry.get(`${CHILD}-2`)?.history?.rootSessionId).toBe(b);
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
		const model = createSseTestModel("https://balance.invalid/v1");
		kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
		const gateway = captureFetch(({ url }, index) => {
			if (!url.startsWith(model.baseUrl)) return new Response(null, { status: 404 });
			if (index) return sseResponse(createCompletedCodexSse("42 dollars."));
			const events = codexResponseEvents({
				text: "The outstanding balance is",
				response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			});
			events.at(-1)!.type = "response.incomplete";
			return sseResponse(toSse(events));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(gateway));
		const options = quietOptions({ "compaction.enabled": true, "compaction.asyncEnabled": false });
		options.settings.maxContext = 30_000;
		const session = await kit.start({
			...options,
			model,
			toolNames: [],
			// Keep the same token pressure but stay below the 95 KB handoff trigger on continuation.
			customSystemPrompt: " do".repeat(20_000),
		});
		await session.prompt("Report the outstanding balance.");
		await session.waitForIdle();
		expect(gateway.requests).toHaveLength(2);
		expect(JSON.stringify(gateway.requests[1]!.body.input)).toContain("The outstanding balance is");
		expect(session.messages.find(m => m.role === "assistant")?.stopReason).toBe("length");
		expect(session.messages.filter(m => m.role === "assistant").map(textOf)).toEqual([
			"The outstanding balance is",
			"42 dollars.",
		]);
	});

	it("uses an isolated role for oversized HTTP history, remembers its summary, and preserves unbounded uploads", async () => {
		const model = { ...createSseTestModel("https://byte-test.invalid/v1"), contextWindow: 200_000, maxTokens: 4096 };
		const compressor = createMockModel({
			id: "log-summary",
			handler: { content: ["Log finding: port 8081 is closed."] },
		});
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
		kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
		const gateway = captureFetch();
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(gateway));
		const log = " service log".repeat(10_000);
		for (const cap of [200_000, undefined]) {
			const options = quietOptions({
				modelRoles: { compress: `mock/${compressor.id}` },
				"providers.openaiWebsockets": "off",
			});
			options.settings.maxContext = cap;
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			// Unprocessed input needs a digest, not a handoff of completed work.
			sessionManager.appendMessage({ role: "user", content: log, timestamp: Date.now() });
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
			expect(session.messages.some(m => m.role === "user" && textOf(m) === log)).toBe(true);
		}
		expect(compressor.calls).toHaveLength(1);
		expect(JSON.stringify(compressor.calls[0]!.context)).toContain(log);
		expect(compressor.calls[0]!.context.tools ?? []).toEqual([]);
		expect(JSON.stringify(compressor.calls[0]!.context.messages)).not.toContain("Report the result.");
		const bodies = gateway.requests.map(request => JSON.stringify(request.body));
		expect(bodies).toHaveLength(3);
		for (const body of bodies.slice(0, 2)) {
			expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
			expect(body).toContain("port 8081 is closed");
			expect(body).toContain("Report the result.");
			expect(body).not.toContain(log);
		}
		expect(bodies[1]).toContain("And the port?");
		expect(Buffer.byteLength(bodies[2]!)).toBeGreaterThan(100_000);
		expect(bodies[2]).toContain(log);
	});

	describe("context compressor", () => {
		async function start(compressor: MockModel) {
			const model = createMockModel({ id: "main" });
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
			const options = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			options.settings.maxContext = 32_000;
			return kit.start({ ...options, model });
		}

		it("carries the earlier tool call summary into a separately summarized failure after a size rejection", async () => {
			const compressor = createMockModel({
				id: "summary",
				responses: [
					{ stopReason: "error", errorMessage: "413 Request Entity Too Large" },
					{ content: ["Read attempted on staging."] },
					{ content: ["Staging file was inaccessible."] },
				],
			});
			const session = await start(compressor);
			const focus = "Keep the exact access failure.";
			const summary = await compressMessages(
				session,
				[
					toolCall("file-17", "read", { path: "staging.conf" }),
					toolResult("file-17", "read", "Permission denied", { isError: true }),
				],
				undefined,
				focus,
			);
			expect(summary).toBe("Staging file was inaccessible.");
			const [, first, second] = compressor.calls.map(call => JSON.stringify(call.context.messages));
			expect(first).toContain(focus);
			expect(second).toContain(focus);
			expect(first).toContain("staging.conf");
			expect(first).toContain("file-17");
			expect(first).not.toContain("Permission denied");
			expect(second).toContain("Read attempted on staging.");
			expect(second).toContain("file-17");
			expect(second).toContain("Permission denied");
		});

		it("discards the partial summary if the last chunk fails for a non-size reason", async () => {
			const compressor = createMockModel({
				id: "summary",
				responses: [
					{ stopReason: "error", errorMessage: "413 Request Entity Too Large" },
					{ content: ["Deployment approved."] },
					{ stopReason: "error", errorMessage: "401 Unauthorized" },
				],
			});
			const session = await start(compressor);
			const summary = await compressMessages(session, [
				createAssistantMessage("Approval received."),
				{ role: "user", content: "Cancel deployment.", timestamp: 2 },
			]);
			expect(JSON.stringify(compressor.calls.at(-1)?.context.messages)).toContain("Deployment approved.");
			expect(summary).toBeUndefined();
		});

		it("does not accept a model's tool request as a summary even when it also returns text and stops", async () => {
			const compressor = createMockModel({
				id: "summary",
				handler: {
					stopReason: "stop",
					content: ["All set", { type: "toolCall", name: "read", arguments: { path: "private.txt" } }],
				},
			});
			const session = await start(compressor);
			const summary = await compressMessages(session, [createAssistantMessage("Inspect the logs.")]);
			expect(compressor.calls).toHaveLength(1);
			expect(summary).toBeUndefined();
		});

		it("keeps signed references private and replaces inline images only for bounded summaries", async () => {
			const compressor = createMockModel({ id: "summary", handler: { content: ["Checked the attachment."] } });
			compressor.input.push("image");
			const model = createMockModel({ id: "main", handler: { content: ["## Goal\nHanded off the attachment."] } });
			model.input.push("image");
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
			const options = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			const image = {
				...IMAGE_ONE,
				url: "https://chat.invalid/private?signature=secret",
				providerFile: { provider: "openai" as const, id: "chat-upload" },
			};
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			sessionManager.appendMessage({ role: "user", content: [image], timestamp: 1 });
			sessionManager.appendMessage(createAssistantMessage("Attachment inspected."));
			const ordinary = await kit.start({ ...options, model, sessionManager });
			const handoff = await ordinary.compact(undefined, { mode: "handoff", fastHandoff: {} });
			expect(handoff.summary).toContain("Handed off the attachment.");
			expect(compressor.calls).toHaveLength(0);
			const sent = model.calls[0]!.context.messages;
			const images = sent.flatMap(m =>
				typeof m.content === "string" ? [] : m.content.filter(p => p.type === "image"),
			);
			expect(images).toEqual([IMAGE_ONE]);

			const bounded = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			bounded.settings.maxContext = 32_000;
			const session = await kit.start({ ...bounded, model });
			const broken = { ...image, data: Buffer.from("broken screenshot").toString("base64") };
			expect(await compressMessages(session, [{ role: "user", content: [broken], timestamp: 1 }])).toBe(
				"Checked the attachment.",
			);
			expect(compressor.calls).toHaveLength(1);
			const projected = JSON.stringify(compressor.calls[0]!.context.messages);
			expect(projected).toContain("图片文字识别失败");
			expect(projected).not.toContain('"type":"image"');
			expect(projected).not.toContain(broken.data);
			for (const payload of [JSON.stringify(sent), projected]) {
				expect(payload).not.toContain("chat-upload");
				expect(payload).not.toContain("signature=secret");
			}
		});

		it("applies a valid manual handoff even when the document is longer than the OCR exchange", async () => {
			const compressor = createMockModel({ id: "summary" });
			const model = createMockModel({
				id: "main",
				handler: {
					content: [
						"## Goal\nThe user supplied two ticket screenshots and asked whether the numbers match. Neither image provided readable text. No comparison could be made. The user needs to send both numbers as text or provide new screenshots.",
					],
				},
			});
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
			const options = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			options.settings.maxContext = 98_000;
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			const missing = { ...IMAGE_ONE, data: "" };
			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "Compare the tickets." }, missing, missing],
				timestamp: 1,
			});
			sessionManager.appendMessage(createAssistantMessage("Neither number was readable."));
			const session = await kit.start({ ...options, model, sessionManager });
			await session.compact(undefined, { mode: "handoff", fastHandoff: {} });
			expect(model.calls).toHaveLength(1);
			expect(compressor.calls).toHaveLength(0);
			expect(sessionManager.getLatestCompaction()?.summary).toContain("No comparison could be made.");
			expect(JSON.stringify(model.calls[0]!.context.messages)).not.toContain('"type":"image"');
		});

		it("does not send history to another provider when the session switches to offline models", async () => {
			const compressor = createMockModel({ id: "summary", handler: { content: ["Initial summary"] } });
			const model = createMockModel({ id: "main", provider: "local-chat" });
			const options = quietOptions({ modelRoles: { compress: `mock/${compressor.id}` } });
			options.settings.maxContext = 32_000;
			kit.authStorage.keys.setRuntime(model.provider, "test-key");
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
			const session = await kit.start({ ...options, model });
			expect(await compressMessages(session, [createAssistantMessage("Public notes")])).toBe("Initial summary");

			cfgOffline.set(options.settings, true);
			expect(await compressMessages(session, [createAssistantMessage("Private notes")])).toBeUndefined();
			expect(compressor.calls).toHaveLength(1);
		});

		it("propagates cancellation during a summary instead of returning partial work for fallback", async () => {
			const controller = new AbortController();
			const compressor = createMockModel({
				id: "summary",
				handler() {
					controller.abort(new Error("Stopped by user"));
					return { content: ["Interrupted summary"] };
				},
			});
			const session = await start(compressor);
			await expect(
				compressMessages(session, [createAssistantMessage("Inspect the logs.")], controller.signal),
			).rejects.toThrow("Stopped by user");
		});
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
		const journal = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "model_usage" && entry.purpose === "compaction:compress");
		expect(journal).toHaveLength(bodies.length);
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

	it("refuses a focused handoff from over-window history and preserves the original context", async () => {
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

		await expect(session.compact("Prioritize health routes.", { mode: "handoff" })).rejects.toThrow(
			"Focused handoff needs more room to include the conversation.",
		);
		expect(model.calls).toHaveLength(0);
		expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		const context = JSON.stringify(session.messages);
		expect(context).toContain("Inventory public routes.");
		expect(context).toContain("Keep route A or B?");
		expect(context).toContain("Keep route A.");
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
				// Reclaim enough of the billed input to return below the recovery threshold.
				content: [{ type: "text", text: " raw evidence".repeat(4_000) }],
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
				// A full input window with no delivered answer still starts formal compaction.
				return { stopReason: "length", content: [], usage: { input: 29_900 } };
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
			// The retry must still be too large after the summary is saved.
			const getBreakdown = session.getContextBreakdown.bind(session);
			vi.spyOn(session, "getContextBreakdown").mockImplementation(options => {
				const breakdown = getBreakdown(options);
				return breakdown && !cancelled && sessionManager.getLatestCompaction()
					? { ...breakdown, usedTokens: 40_000 }
					: breakdown;
			});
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

	it.each([
		{ errors: [403, 407, 407, 407], summary: "success" },
		{ errors: [503, 500, 413], summary: "failed" },
		{ errors: [413, 413, 403], summary: "too large" },
		{ errors: [0, 0, 0], summary: "success" },
		{ errors: [407], summary: "unneeded" },
		{ errors: [500, 500, 500], summary: "preflight" },
	])(
		"bounded Codex HTTP retries the original input once for $errors, then uses one summary ($summary)",
		async ({ errors, summary }) => {
			const model = createSseTestModel("https://gateway.invalid/v1");
			const compressor = { ...createSseTestModel("https://summary.invalid/v1"), id: "retry-summary" };
			// The pending input pushes the request beyond 100 KB; the original prefix fits with the handoff prompt.
			const log = " service log".repeat(summary === "preflight" ? 7_000 : 3_000);
			const question = "Explain the result.";
			const pending = summary === "preflight" ? `${question}\n${" pending evidence".repeat(800)}` : question;
			const requests: string[] = [];
			const summaries: string[] = [];
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model, compressor]);
			kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch((input, init) => {
					const url = input instanceof Request ? input.url : String(input);
					const handoff =
						summary === "preflight" && url.startsWith(model.baseUrl) && !String(init?.body).includes(question);
					if (handoff || url.startsWith(compressor.baseUrl)) {
						summaries.push(String(init?.body));
						if (summary === "failed")
							return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
						return sseResponse(
							createCompletedCodexSse(
								summary === "too large"
									? log.repeat(2)
									: `${handoff ? "## Goal\n" : ""}The deployment failed on port 8123.`,
							),
						);
					}
					if (!url.startsWith(model.baseUrl)) return new Response(null, { status: 404 });
					const body = JSON.parse(String(init?.body)) as { input: unknown };
					requests.push(JSON.stringify(body.input));
					const status = errors[requests.length - 1];
					if (status === undefined) {
						const reply = requests.length === errors.length + 1 ? "Report complete." : "Second report complete.";
						return sseResponse(createCompletedCodexSse(reply));
					}
					if (!status) throw new DOMException("Timed out before first response", "TimeoutError");
					return Response.json({ error: { message: "Unavailable" } }, { status });
				}),
			);
			const options = quietOptions({
				modelRoles: { compress: `${compressor.provider}/${compressor.id}` },
				"providers.openaiWebsockets": "off",
				"retry.enabled": true,
				"retry.maxRetries": 8,
				"retry.baseDelayMs": 1,
			});
			options.settings.maxContext = 98_000;
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			sessionManager.appendMessage({ role: "user", content: "Review the deployment.", timestamp: 1 });
			sessionManager.appendMessage(createAssistantMessage(log));
			const session = await kit.start({
				...options,
				model,
				sessionManager,
				toolNames: [],
				customSystemPrompt: summary === "preflight" ? "Report the cause. ".repeat(300) : "Report the cause.",
			});
			const attempts: number[] = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_start") attempts.push(event.attempt);
			});
			await session.prompt(pending);
			await session.waitForIdle();
			expect(attempts).toEqual(errors.map((_, index) => index + 1));
			expect(requests).toHaveLength(errors.length + 1);
			expect(requests[0]).toContain(summary === "preflight" ? "port 8123" : log);
			expect(requests[1]).toBe(requests[0]);
			expect(summaries).toHaveLength(errors.length > 1 ? 1 : 0);
			if (errors.length > 1) {
				expect(summaries[0]).toContain(log);
				for (const body of requests.slice(2)) {
					expect(body).not.toContain(log);
					expect(body).toContain(question);
				}
				if (summary === "success") expect(requests[2]).toContain("port 8123");
			}
			expect(session.getLastAssistantMessage()?.content).toContainEqual(
				expect.objectContaining({ text: "Report complete." }),
			);
			expect(
				sessionManager
					.getEntries()
					.some(
						entry =>
							entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message) === log,
					),
			).toBe(true);
			if (summary === "preflight") {
				expect(JSON.parse(summaries[0]!).model).toBe(model.id);
				expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(false);
				expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
				// Handoff and the first retry preserve the whole pending input. Repeated
				// service failures then trigger ordinary bounded recovery, not another handoff.
				expect(requests[0]).toContain(" pending evidence".repeat(800));
				for (const body of requests) expect(body.match(/Explain the result\./g)).toEqual([question]);
				expect(requests.at(-1)!.match(/pending evidence/g)!.length).toBeLessThan(800);

				await session.prompt(question);
				await session.waitForIdle();
				expect(requests).toHaveLength(errors.length + 2);
				expect(requests.at(-1)?.match(/Explain the result\.|Report complete\./g)).toEqual([
					question,
					"Report complete.",
					question,
				]);
				expect(session.getLastAssistantMessage()?.content).toContainEqual(
					expect.objectContaining({ text: "Second report complete." }),
				);
			} else {
				expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
			}
		},
	);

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
		const model = createSseTestModel("https://inventory.invalid/v1");
		kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
		const requests: { role?: string }[][] = [];
		const gateway = captureFetch(({ url, body }) => {
			if (!url.startsWith(model.baseUrl)) return new Response(null, { status: 404 });
			requests.push(body.input as { role?: string }[]);
			if ([1, 2, 4, 5].includes(requests.length)) {
				return Response.json({ error: { message: "Forbidden" } }, { status: 403 });
			}
			const reply =
				requests.length === 3 ? `Grouped by module.\n${secondLog}\nAll routes listed.` : "Inventory complete.";
			return sseResponse(createCompletedCodexSse(reply));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(gateway));
		const options = quietOptions({ "retry.baseDelayMs": 1 });
		options.settings.maxContext = 30_000;
		const session = await kit.start({
			...options,
			sessionManager,
			model,
			toolNames: [],
			customSystemPrompt: "Report the routes.",
		});
		const attempts: number[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") attempts.push(event.attempt);
		});
		await session.prompt("选 A");
		expect(requests).toHaveLength(3);
		expect(requests[1]).toEqual(requests[0]);
		const retried = JSON.stringify(requests[2]);
		expect(retried.length).toBeLessThan(JSON.stringify(requests[0]).length);
		for (const text of [goal, question, "选 A"]) expect(retried).toContain(text);
		expect(retried).not.toContain(log);
		await session.prompt("Continue the inventory.");
		expect(requests).toHaveLength(6);
		const next = requests[3]!;
		const accepted = requests[2]!;
		expect(next.slice(0, accepted.length)).toEqual(accepted);
		expect(JSON.stringify(next.slice(accepted.length))).toContain("Grouped by module.");
		expect(JSON.stringify(next)).toContain("Continue the inventory.");
		expect(JSON.stringify(next)).not.toContain(log);
		expect(attempts).toEqual([1, 2, 1, 2]);
		expect(requests[4]).toEqual(next);
		const reduced = requests[5]!;
		expect(JSON.stringify(next)).toContain("GET /routes/239");
		expect(JSON.stringify(reduced)).not.toContain("GET /routes/239");
		expect(JSON.stringify(reduced)).not.toContain(log);
		expect(reduced.filter(m => m.role === "developer")).toHaveLength(
			accepted.filter(m => m.role === "developer").length,
		);
		await session.prompt("Publish the result.");
		expect(requests[6]!.slice(0, reduced.length)).toEqual(reduced);
		expect(session.getLastAssistantMessage()?.content).toContainEqual(
			expect.objectContaining({ text: "Inventory complete." }),
		);
		expect(session.messages.some(m => m.role === "assistant" && textOf(m) === log)).toBe(true);
		await session.resetSessionContext();
		await session.prompt("Fresh request.");
		expect(requests).toHaveLength(8);
		expect(JSON.stringify(requests.at(-1))).toContain("Fresh request.");
		expect(JSON.stringify(requests.at(-1))).not.toContain(goal);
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

	type DispatchCase = {
		name: string;
		mode?: "normal" | "restricted";
		tools?: string[];
		expectedTools?: string[];
		shortPrompt?: true;
		grepEnabled?: false;
		editMode?: "none";
		structured?: true;
		cap?: number;
	};

	it.each<DispatchCase>([
		{
			name: "--pi with omitted tools and a launch cap",
			expectedTools: ["bash", "edit", "grep", "read", "write"],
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
			expectedTools: ["bash", "grep", "read", "write"],
			shortPrompt: true,
		},
		{
			name: "--pi with grep disabled",
			grepEnabled: false,
			expectedTools: ["bash", "edit", "read", "write"],
			shortPrompt: true,
		},
		{
			name: "--pi with an explicit structured result",
			structured: true,
			expectedTools: ["bash", "edit", "grep", "read", "write", "yield"],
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
			...(testCase.grepEnabled === false ? { "grep.enabled": false } : {}),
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
			expect(systemPrompt?.includes("`grep`:")).toBe(toolNames.includes("grep"));
			if (testCase.editMode === "none") {
				expect(systemPrompt).not.toContain("`edit`: make targeted changes");
				expect(systemPrompt).toContain("`write`: create or fully replace files");
			}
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
});
