import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayUsageItems, type DisplayMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { usageMetrics } from "../src/ui/overlays/panels/usage-row";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

// 60s of elapsed: 30s between the prompt and the final response's creation,
// plus a 30s provider request — formatDuration renders this as "1m".
const PROMPT_AT = new Date(2026, 0, 2, 3, 4, 5).getTime();
const RESPONSE_CREATED_AT = PROMPT_AT + 30_000;
const REQUEST_DURATION_MS = 30_000;
const USAGE_LABEL = "4.2K";
const TURN_ELAPSED_LABEL = "Δ 1m";

type AssistantFixture = Extract<AgentMessage, { role: "assistant" }>;

function assistantMessage(overrides: Partial<AssistantFixture> = {}): AssistantFixture {
	const message = createAssistantMessage("done");
	return {
		...message,
		usage: { ...message.usage, input: 4242, output: 7, totalTokens: 4249 },
		timestamp: RESPONSE_CREATED_AT,
		duration: REQUEST_DURATION_MS,
		completedAt: PROMPT_AT + 60_000,
		...overrides,
	};
}

const userMessage = (): AgentMessage => ({ role: "user", content: "build it", timestamp: PROMPT_AT });
const developer = (synthetic: boolean, userInitiated?: boolean): AgentMessage => ({
	role: "developer",
	content: "continue",
	synthetic,
	userInitiated,
	timestamp: userInitiated ? PROMPT_AT : RESPONSE_CREATED_AT + 5_000,
});
const userPrompt = (customType: "skill-prompt" | "collab-prompt"): AgentMessage => ({
	role: "custom",
	customType,
	attribution: "user",
	content: "build it",
	display: customType === "collab-prompt",
	timestamp: PROMPT_AT,
});
const elapsedRows = (text: string): string[] => text.match(/Δ [^\s]+/g) ?? [];

const transcriptText = (ctx: InteractiveModeContext): string => renderTranscript(ctx).join("\n");

describe("usage row turn elapsed", () => {
	const ALL_USAGE = new Set(USAGE_ITEMS);
	const { usage } = assistantMessage();

	it("puts the bare-delta prompt→yield time right after the timestamp, apart from the ttft", () => {
		const metrics = usageMetrics({
			usage,
			durationMs: REQUEST_DURATION_MS,
			ttftMs: 6_700,
			timestamp: PROMPT_AT,
			turnElapsedMs: 60_000,
			items: ALL_USAGE,
		});
		expect(metrics.slice(0, 2)).toEqual([{ value: "2026-01-02 03:04:05" }, { value: TURN_ELAPSED_LABEL }]);
		expect(metrics).toContainEqual({ icon: "icon.time", value: "6.7s" });
	});

	it("omits the delta when no elapsed is supplied", () => {
		expect(usageMetrics({ usage, items: ALL_USAGE }).some(metric => metric.value.includes("Δ"))).toBe(false);
	});

	it("rounds fractional elapsed so the label never prints a raw float", () => {
		// `message.duration` comes from performance.now(); the combined value must
		// not leak the fraction into the label (roboomp: unstable oversized text).
		const values = usageMetrics({
			usage,
			turnElapsedMs: 347.28381699998863,
			items: ALL_USAGE,
		}).map(metric => metric.value);
		expect(values).toContain("Δ 347ms");
		expect(values.join(" ")).not.toContain("347.28381699998863");
	});
});

describe("transcript replay turn elapsed", () => {
	/** Replay the transcript under the selected settings; returns the painted text. */
	function replay(
		messages: AgentMessage[],
		overrides: Record<string, unknown> = {},
		displayMode: DisplayMode = "detailed",
	): string {
		const ctx = createInteractiveModeContext({ settings: Settings.isolated(overrides), displayMode });
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages } as SessionContext);
		return transcriptText(ctx);
	}

	const user = userMessage();
	const reply = assistantMessage();
	const itemsWithoutDelta = USAGE_ITEMS.filter(item => item !== "request.delta");

	it.each([
		["enabled", [user, reply], true, 1],
		["disabled", [user, reply], false, 0],
		["missing anchor", [reply], true, 0],
		["missing provider duration", [user, assistantMessage({ duration: undefined })], true, 1],
		["legacy reply without local completion", [user, assistantMessage({ completedAt: undefined })], true, 0],
		["automatic synthetic run clears anchor", [user, reply, developer(true), reply], true, 1],
		["same-turn reminder keeps anchor", [user, reply, developer(false), reply], true, 2],
		["operator continue supplies an anchor", [developer(true, true), reply], true, 1],
		["user-invoked skill supplies an anchor", [userPrompt("skill-prompt"), reply], true, 1],
		["peer prompt supplies an anchor", [userPrompt("collab-prompt"), reply], true, 1],
		[
			"agent redirect keeps anchor",
			[
				user,
				reply,
				{
					role: "user",
					content: "stop looping",
					synthetic: true,
					attribution: "agent",
					timestamp: RESPONSE_CREATED_AT + 5_000,
				},
				reply,
			],
			true,
			2,
		],
	] satisfies Array<[string, AgentMessage[], boolean, number]>)("%s", (_name, messages, enabled, count) => {
		const rendered = replay(messages, { "display.usage.items": enabled ? USAGE_ITEMS : itemsWithoutDelta });
		if (_name === "enabled") expect(rendered).toContain(USAGE_LABEL);
		expect(elapsedRows(rendered)).toEqual(Array.from({ length: count }, () => TURN_ELAPSED_LABEL));
	});

	it.each(["detailed", "concise", "clean", "compact"] as const)(
		"shows no Δ by default and shows it only on the completed turn when selected in %s mode",
		mode => {
			const request = assistantMessage({
				content: [{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "notes.txt" } }],
				stopReason: "toolUse",
				completedAt: PROMPT_AT + 10_000,
			});
			const result: AgentMessage = {
				role: "toolResult",
				toolCallId: "read-one",
				toolName: "read",
				content: [{ type: "text", text: "notes" }],
				timestamp: PROMPT_AT + 20_000,
				isError: false,
			};
			const messages = [user, request, result, reply];
			const defaults = replay(messages, {}, mode);
			expect(defaults).toMatch(/1m.*this turn/);
			expect(elapsedRows(defaults)).toEqual([]);

			const enabled = replay(messages, { "display.usage.items": ["request.delta"] }, mode);
			expect(elapsedRows(enabled)).toEqual([TURN_ELAPSED_LABEL]);
			expect(enabled).not.toContain(USAGE_LABEL);
		},
	);

	it("does not enable Δ when only the old Turn time setting is present", () => {
		const rendered = replay([user, reply], { "display.showTurnTime": true });
		expect(rendered).toMatch(/1m.*this turn/);
		expect(elapsedRows(rendered)).toEqual([]);
	});

	it("hides both kinds of elapsed time when Usage Lines is off", () => {
		const rendered = replay([user, reply], {
			"display.usage.enabled": false,
			"display.usage.items": ["turn.time", "request.delta"],
		});
		expect(rendered).not.toContain("this turn");
		expect(elapsedRows(rendered)).toEqual([]);
	});

	it("replays a reply's persisted completion time without inventing an outside wait", () => {
		const first = assistantMessage({ timestamp: PROMPT_AT + 5_000, completedAt: PROMPT_AT + 10_000 });
		const settings = { "display.usage.items": ["request.delta"] };
		expect(elapsedRows(replay([user, first], settings, "compact"))).toEqual(["Δ 10.0s"]);
	});

	it("keeps the elapsed time but does not print zero counters for an unbilled reply", () => {
		const rendered = replay([user, assistantMessage({ usage: createAssistantMessage("done").usage })], {
			"display.usage.items": USAGE_ITEMS,
		});
		const metrics = rendered.split("\n").find(line => line.includes("Δ "));
		expect(metrics?.trim()).toBe(TURN_ELAPSED_LABEL);
	});

	it("can show usage without elapsed time", () => {
		const rendered = replay([user, reply], { "display.usage.items": ["request.input"] });
		expect(rendered).toContain(USAGE_LABEL);
		expect(elapsedRows(rendered)).toEqual([]);
	});
});

describe("focus-attach mid-turn keeps the prompt→yield delta", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		cfgDisplayUsageItems.set(settings, [...USAGE_ITEMS]);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	function createFixture() {
		const streamState: { isStreaming: boolean; runStartedAt?: number } = { isStreaming: false };
		const ctx = createInteractiveModeContext({
			session: {
				get isStreaming() {
					return streamState.isStreaming;
				},
				get runStartedAt() {
					return streamState.runStartedAt;
				},
			},
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		ctx.eventController = controller;
		return { ctx, controller, helpers, streamState };
	}

	async function driveAssistantTurn(
		controller: EventController,
		input?: AgentMessage,
		message = assistantMessage(),
		finish = true,
	): Promise<void> {
		if (input) await controller.handleEvent({ type: "message_start", message: input });
		await controller.handleEvent({ type: "message_start", message });
		await controller.handleEvent({ type: "message_end", message });
		if (finish) await controller.handleEvent({ type: "agent_end", messages: [message] });
	}

	it("hands the replayed user timestamp to the controller during a streaming attach", async () => {
		const { ctx, controller, helpers, streamState } = createFixture();
		streamState.isStreaming = true;
		controller.resetTranscriptAnchors();
		helpers.renderSessionContext({ messages: [userMessage(), assistantMessage()] } as SessionContext);
		await driveAssistantTurn(controller);
		expect(transcriptText(ctx)).toContain(TURN_ELAPSED_LABEL);
		expect(transcriptText(ctx)).toContain(USAGE_LABEL);
	});

	it("counts a length continuation once, live and after replay, without losing either request", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta", "request.input", "turn.tokens"]);
		const { ctx, controller, helpers } = createFixture();
		const first = assistantMessage({ stopReason: "length", completedAt: PROMPT_AT + 40_000 });
		const last = assistantMessage({ timestamp: PROMPT_AT + 41_000 });
		await driveAssistantTurn(controller, userMessage(), first, false);
		expect(elapsedRows(transcriptText(ctx))).toEqual([]);
		expect(transcriptText(ctx)).not.toContain("this turn");
		await driveAssistantTurn(controller, developer(false), last);
		const check = () => {
			const screen = transcriptText(ctx);
			expect(elapsedRows(screen)).toEqual([TURN_ELAPSED_LABEL]);
			expect(screen.match(/4\.2K/g)).toHaveLength(2);
			expect(screen).toContain("8.5K tok this turn");
		};
		check();
		ctx.shell.transcript.clear();
		helpers.renderSessionContext({ messages: [userMessage(), first, last] } as SessionContext);
		check();
	});

	it("keeps an open length stop pending across a transcript rebuild until the run ends", async () => {
		const { ctx, controller, helpers, streamState } = createFixture();
		const last = assistantMessage({ stopReason: "length" });
		streamState.runStartedAt = PROMPT_AT;
		helpers.renderSessionContext({ messages: [userMessage(), last] } as SessionContext);
		expect(elapsedRows(transcriptText(ctx))).toEqual([]);
		streamState.runStartedAt = undefined;
		await controller.handleEvent({ type: "agent_end", messages: [last] });
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("shows the final delta when a length stop ends the run without continuation", async () => {
		const { ctx, controller, helpers } = createFixture();
		const last = assistantMessage({ stopReason: "length" });
		await driveAssistantTurn(controller, userMessage(), last);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
		ctx.shell.transcript.clear();
		helpers.renderSessionContext({ messages: [userMessage(), last] } as SessionContext);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("uses a replayed reply's persisted timing, even before the run ends", async () => {
		const { ctx, controller, helpers, streamState } = createFixture();
		streamState.runStartedAt = PROMPT_AT;
		const reply = assistantMessage();
		helpers.renderSessionContext({ messages: [userMessage(), reply] } as SessionContext);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
		await controller.handleEvent({ type: "agent_end", messages: [{ ...reply, completedAt: undefined }] });
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("keeps both completed replies' Δ rows in place through repeated redraws", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta"]);
		const { ctx, controller, helpers, streamState } = createFixture();
		const nextPromptAt = PROMPT_AT + 70_000;
		streamState.runStartedAt = nextPromptAt;
		const messages: AgentMessage[] = [
			userMessage(),
			assistantMessage({ content: [{ type: "text", text: "Previous answer" }] }),
			{ role: "user", content: "Next question", timestamp: nextPromptAt },
			assistantMessage({
				content: [{ type: "text", text: "Current answer" }],
				timestamp: nextPromptAt + 1_000,
				completedAt: nextPromptAt + 2_000,
			}),
		];

		for (let i = 0; i < 2; i++) {
			ctx.shell.transcript.clear();
			helpers.renderSessionContext({ messages } as SessionContext);
			const screen = transcriptText(ctx);
			expect(elapsedRows(screen)).toEqual([TURN_ELAPSED_LABEL, "Δ 2.0s"]);
			expect(screen).toMatch(/Previous answer[\s\S]*Δ 1m[\s\S]*Next question[\s\S]*Current answer[\s\S]*Δ 2\.0s/);
		}
		await controller.handleEvent({ type: "agent_end", messages: messages.slice(2) });
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL, "Δ 2.0s"]);
	});

	it.each(["next run", "same run"])("clears a stale live prompt anchor in the %s", async when => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await driveAssistantTurn(controller, userMessage());
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
		if (when === "next run") await controller.handleEvent({ type: "agent_start" });
		await driveAssistantTurn(controller, when === "same run" ? developer(true) : undefined);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("times no prompt-less run from the prompt of an idle view shown again", async () => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await driveAssistantTurn(controller, userMessage());
		await controller.handleEvent({ type: "agent_end", messages: [] });
		const anchors = controller.parkAnchors();
		if (!anchors) throw new Error("an idle view parks its anchors");
		controller.resetTranscriptAnchors();
		controller.restoreParkedAnchors(anchors);
		await controller.handleEvent({ type: "agent_start" });
		await driveAssistantTurn(controller);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("seeds the delta from a user-invoked skill prompt in the live path", async () => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await driveAssistantTurn(controller, userPrompt("skill-prompt"));
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("shows one usage row when a paused reply is the run's end", async () => {
		const { ctx, controller } = createFixture();
		const first = assistantMessage({ timestamp: PROMPT_AT + 5_000, completedAt: PROMPT_AT + 10_000 });
		await driveAssistantTurn(controller, userMessage(), first, false);
		await controller.handleEvent({ type: "agent_pause", messages: [first], yielded: true, awaiting: true });
		await controller.handleEvent({ type: "agent_end", messages: [first] });
		const rows = transcriptText(ctx)
			.split("\n")
			.filter(line => (line.includes(USAGE_LABEL) || line.includes("Δ ")) && !line.includes("this turn"));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain(USAGE_LABEL);
		expect(rows[0]).toContain("Δ ");
	});

	it("shows a reply's elapsed row while the run waits and times the resumed reply from the same prompt", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta"]);
		const { ctx, controller } = createFixture();
		const first = assistantMessage({ timestamp: PROMPT_AT + 5_000, completedAt: PROMPT_AT + 10_000 });
		await driveAssistantTurn(controller, userMessage(), first, false);
		expect(elapsedRows(transcriptText(ctx))).toEqual(["Δ 10.0s"]);
		await controller.handleEvent({ type: "agent_pause", messages: [first], yielded: true, awaiting: true });
		expect(elapsedRows(transcriptText(ctx))).toEqual(["Δ 10.0s"]);
		await controller.handleEvent({ type: "agent_start" });
		await driveAssistantTurn(controller);
		// The woken loop continues the same run, so both replies get their prompt→yield Δ.
		expect(elapsedRows(transcriptText(ctx))).toEqual(["Δ 10.0s", TURN_ELAPSED_LABEL]);
	});

	it("shows Δ for the reply, not a failed unbilled attempt, live and on replay", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta"]);
		const { ctx, controller, helpers } = createFixture();
		const prompt = userMessage();
		const failed = assistantMessage({
			usage: createAssistantMessage("").usage,
			content: [],
			stopReason: "error",
			errorMessage: "Provider timed out",
			completedAt: PROMPT_AT + 5_000,
		});
		const reply = assistantMessage();
		await driveAssistantTurn(controller, prompt, failed, false);
		expect(elapsedRows(transcriptText(ctx))).toEqual([]);
		await driveAssistantTurn(controller, undefined, reply);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);

		ctx.shell.transcript.clear();
		helpers.renderSessionContext({ messages: [prompt, failed, reply] } as SessionContext);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("shows only the elapsed time on a live unbilled reply when token metrics are also selected", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta", "request.input", "request.output"]);
		const { ctx, controller } = createFixture();
		const unbilled = assistantMessage({ usage: createAssistantMessage("done").usage });
		await driveAssistantTurn(controller, userMessage(), unbilled);
		const row = transcriptText(ctx)
			.split("\n")
			.find(line => line.includes("Δ "));
		expect(row?.trim()).toBe(TURN_ELAPSED_LABEL);

		cfgDisplayUsageItems.set(settings, ["request.input", "request.output"]);
		await driveAssistantTurn(controller, userMessage());
		// The first turn's row stays in the transcript; only the new row has no Δ.
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
		expect(transcriptText(ctx)).toContain(USAGE_LABEL);
	});

	it("keeps every reply's Δ when one run holds several timed replies", async () => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await controller.handleEvent({ type: "agent_start" });
		const first = assistantMessage({ content: [{ type: "text", text: "first" }] });
		const second = assistantMessage({
			content: [{ type: "text", text: "second" }],
			timestamp: RESPONSE_CREATED_AT + 5_000,
			completedAt: PROMPT_AT + 65_000,
		});
		await driveAssistantTurn(controller, userMessage(), first, false);
		await driveAssistantTurn(controller, undefined, second, false);
		await controller.handleEvent({ type: "agent_end", messages: [first, second] });
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL, "Δ 1m5s"]);
	});

	it("rebuild of an open run keeps every reply's Δ", async () => {
		const { ctx, controller, helpers, streamState } = createFixture();
		streamState.isStreaming = true;
		streamState.runStartedAt = PROMPT_AT;
		controller.resetTranscriptAnchors();
		const first = assistantMessage({ content: [{ type: "text", text: "first" }] });
		const second = assistantMessage({
			content: [{ type: "text", text: "second" }],
			completedAt: PROMPT_AT + 65_000,
		});
		helpers.renderSessionContext({
			messages: [userMessage(), first, second],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});
		const screen = transcriptText(ctx);
		expect(screen).toMatch(/first[\s\S]*Δ 1m[\s\S]*second[\s\S]*Δ 1m5s/);
		expect(elapsedRows(screen)).toEqual([TURN_ELAPSED_LABEL, "Δ 1m5s"]);
		await controller.handleEvent({ type: "agent_end", messages: [first, second] });
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL, "Δ 1m5s"]);
	});
});

describe("AgentSession synthetic follow-up marking", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		dir = TempDir.createSync("pi-turn-time-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	});
	afterAll(async () => {
		authStorage.close();
		await dir.remove();
	});

	function createSession(onRequest?: () => void) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({
			handler: async () => {
				onRequest?.();
				return { content: ["Done"] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		const sessionManager = SessionManager.inMemory();
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			extensionRunner: {
				emit: async () => undefined,
				emitBeforeAgentStart: async () => undefined,
				hasHandlers: () => false,
				emitSessionStop: async () => undefined,
			} as unknown as ExtensionRunner,
		});
		return { agent, session, sessionManager };
	}

	it("marks a queued synthetic follow-up as a run-initiating developer message", async () => {
		const { agent, session } = createSession();
		try {
			// The approved-plan execution path queues the hidden directive this way
			// (plan approval racing a busy turn); the queued developer message must
			// carry the run-initiating synthetic marker so replay clears the
			// preceding user prompt's anchor.
			await session.followUp("approved plan", undefined, { synthetic: true });
			const developer = agent.peekFollowUpQueue().find(message => message.role === "developer");
			expect(developer?.synthetic).toBe(true);
		} finally {
			await session.dispose();
		}
	});
	it("persists a user-attributed custom prompt with its original submission timestamp", async () => {
		// Separate the submission instant from the post-provider emission.
		const submittedAt = PROMPT_AT;
		const { session, sessionManager } = createSession(() => setSystemTime(submittedAt + 150));
		setSystemTime(submittedAt);
		try {
			await session.promptCustomMessage({
				customType: "collab-prompt",
				content: "hello from the peer",
				display: true,
				attribution: "user",
			});
			await session.waitForIdle();
			const entry = sessionManager.getEntries().find(entry => entry.type === "custom_message");
			const entryMs = Date.parse(entry?.timestamp ?? "");
			// The entry carries the submission instant, not the post-run emission.
			expect(entryMs).toBe(submittedAt);
		} finally {
			setSystemTime();
			await session.dispose();
		}
	});
});
