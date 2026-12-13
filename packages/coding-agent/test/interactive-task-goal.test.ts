/**
 * Contracts: `/task-goal` in the interactive terminal.
 *
 * One observable user contract — set a multiline objective, let the primary run finish,
 * independently review it, deliver a queued `user` continuation, clear/pause, and recover
 * after a genuine user turn — runs unchanged in Team and Vibe sessions. The
 * terminal shows the setting in live chat only, renders exactly one short Chinese
 * phase row, and exposes only the three review settings. The real `@smol`
 * side-request seam (`instrumentedCompleteSimple`) exercises review timing,
 * message roles, and which messages reach the session log end to end.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import { setTimeout as abortableDelay } from "node:timers/promises";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Context, ImageContent, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockCall, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionUISelectItem } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { TaskGoalConfig, TaskGoalPhase, TaskGoalVerdict } from "@oh-my-pi/pi-coding-agent/session/task-goal";
import {
	cfgTaskGoalIntervalSeconds,
	cfgTaskGoalMaxRetries,
	cfgTaskGoalReviewCount,
	readTaskGoalConfig,
} from "@oh-my-pi/pi-coding-agent/session/task-goal-settings";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { isDocumentWorkMode } from "@oh-my-pi/pi-coding-agent/work-modes/definitions";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { type } from "@oh-my-pi/omptype";
import unattendedBlock from "../src/prompts/goals/goal-autopilot-unattended.md" with { type: "text" };
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { pressKey } from "./helpers/mode-terminal";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { type ModeHarness, useModeHarness } from "./helpers/tcodingagen19";

// These tests drive a real terminal, so one case routinely outlives bun's 5s default.
// The internal screen waits keep their own 5s budget and must fail (with the viewport)
// before the test timeout does instead of racing it.
setDefaultTimeout(15_000);

const AUTHORIZATION_TEXT = "本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。";

/** 缺项续办在监督文本后空行原样追加的无人值守指令块；锚点句用于“不含块”的负向断言。 */
const BLOCK_ANCHOR = "禁止停下来等待用户决策";
function withUnattendedBlock(text: string): string {
	return text + "\n\n" + unattendedBlock;
}

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

/** Real tool wiring for the Team/Vibe variants; the review itself never uses tools. */
const toolConfig = (tools: string[], builtIns = tools): Partial<AgentSessionConfig> => ({
	toolRegistry: new Map(tools.map(name => [name, stubTool(name)])),
	builtInToolNames: builtIns,
	createVibeTools: mode => [...VIBE_TOOL_NAMES, ...(isDocumentWorkMode(mode) ? ["write", "edit"] : [])].map(stubTool),
});

interface Variant {
	readonly name: string;
	/** Enter the mode through its real state toggle before the goal is set. */
	readonly enter: (h: ModeHarness) => Promise<void>;
}

const ORDINARY_VARIANT: Variant = { name: "ordinary", enter: async () => {} };
const VIBE_VARIANT: Variant = { name: "Vibe", enter: h => h.mode.handleVibeModeCommand().then(() => {}) };
const VARIANTS: readonly Variant[] = [
	{ name: "Team", enter: h => h.mode.handleVibeModeCommand(undefined, undefined, "team").then(() => {}) },
	VIBE_VARIANT,
];

interface ReviewCall {
	readonly prompt: string;
	readonly signal: AbortSignal | undefined;
}

interface ReviewSpy {
	readonly calls: ReviewCall[];
}

/** The primary agent's run stream; `responses` are consumed one model call at a time. */
function installPrimary(
	h: ModeHarness,
	handler: (call: number, call_: MockCall) => Promise<string> | string,
): MockModel {
	const mock = createMockModel();
	mock.fallback = async () => {
		const index = mock.calls.length - 1;
		return { content: [await handler(index, mock.calls[index]!)] };
	};
	h.session.agent.streamFn = mock.stream;
	return mock;
}

/** A quiet primary that finishes every turn immediately with `reply`. */
function immediatePrimary(h: ModeHarness, reply = "Implemented the objective."): MockModel {
	return installPrimary(h, () => reply);
}

/**
 * Route every `@smol` verdict request through this script; `undefined` returns an empty
 * assistant reply (an invalid verdict), used for fail-closed branches.
 */
function installReviews(
	script: (call: number, spy: ReviewSpy) => TaskGoalVerdict | undefined | Promise<TaskGoalVerdict | undefined>,
): ReviewSpy {
	const spy: ReviewSpy = { calls: [] };
	const implementation = (async (
		_model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions,
	): Promise<AssistantMessage> => {
		spy.calls.push({ prompt: context.messages.map(messageText).join("\n"), signal: options.signal });
		const verdict = await script(spy.calls.length, spy);
		return createAssistantMessage(verdict === undefined ? "" : JSON.stringify(verdict));
	}) as unknown as typeof agentCore.instrumentedCompleteSimple;
	vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(implementation);
	return spy;
}

function configure(settings: Settings, config: Partial<TaskGoalConfig>): void {
	if (config.reviewCount !== undefined) cfgTaskGoalReviewCount.override(settings, config.reviewCount);
	if (config.intervalSeconds !== undefined) cfgTaskGoalIntervalSeconds.override(settings, config.intervalSeconds);
	if (config.maxRetries !== undefined) cfgTaskGoalMaxRetries.override(settings, config.maxRetries);
}

async function waitUntil(predicate: () => boolean, description: string, timeoutMs = 5000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (true) {
		let done: boolean;
		try {
			done = predicate();
		} catch (error) {
			// The harness disposed the terminal under a test that already timed out;
			// stop polling instead of throwing into the next test.
			if (error instanceof Error && error.message.includes("used after dispose")) return;
			throw error;
		}
		if (done) return;
		if (performance.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(5);
	}
}

async function waitForState(h: ModeHarness, phase: TaskGoalPhase) {
	await waitUntil(() => h.session.taskGoalState?.phase === phase, `task goal phase ${phase}`);
	return h.session.taskGoalState!;
}

async function waitForStatus(h: ModeHarness, pattern: string | RegExp): Promise<string[]> {
	const matches = (rows: readonly string[]) =>
		rows.some(row => (typeof pattern === "string" ? row.includes(pattern) : pattern.test(row)));
	await h.term.waitFor(matches);
	return h.term.screen();
}

function messageText(message: { content?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap(part =>
			typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
				? [(part as { text: string }).text]
				: [],
		)
		.join("");
}

function userTexts(session: ModeHarness["session"]): string[] {
	const texts: string[] = [];
	for (const message of session.messages) {
		if (message.role === "user" && "content" in message) texts.push(messageText(message));
	}
	return texts;
}

function callUserTexts(call: MockCall): string[] {
	const texts: string[] = [];
	for (const message of call.context.messages) {
		if (message.role === "user" && "content" in message) texts.push(messageText(message));
	}
	return texts;
}

async function readSessionLog({ session: { sessionManager } }: ModeHarness) {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a file-backed session");
	const jsonl = await Bun.file(file).text();
	const entries = jsonl
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as SessionEntry);
	return { jsonl, entries };
}

function persistedUserTexts(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? [messageText(entry.message)] : [],
	);
}

/** Open the terminal on the main session, then activate the requested variant. */
async function open(h: ModeHarness, variant: Variant): Promise<void> {
	await h.mode.init({ suppressWelcomeIntro: true });
	await variant.enter(h);
}

/** Press Enter on the current draft and resolve when the submission settles. */
function pressSubmit(h: ModeHarness): Promise<void> {
	const { mode } = h;
	const submitFn = mode.composer.onSubmit;
	if (!submitFn) throw new Error("Composer has no submit handler");
	const finished = Promise.withResolvers<void>();
	mode.composer.onSubmit = (...args) => {
		mode.composer.onSubmit = submitFn;
		finished.resolve(Promise.resolve(submitFn(...args)));
	};
	pressKey(mode.shell, "enter");
	return finished.promise;
}

/** Queue a composer submission (slash command or plain prompt) and resolve when it settles. */
function submit(h: ModeHarness, text: string): Promise<void> {
	h.mode.composer.setText(text);
	return pressSubmit(h);
}

/** Submit `text` carrying one attached image, as a paste into the composer would. */
function submitWithImage(h: ModeHarness, text: string, image: ImageContent, link: string): Promise<void> {
	h.mode.composer.setRichText([`${text} `, { type: "image", n: 1 }], [image], [link]);
	return pressSubmit(h);
}

async function pressEscape(h: ModeHarness): Promise<void> {
	h.term.press("escape");
	await h.term.settle();
}

describe("InteractiveMode /task-goal", () => {
	// 120 columns, not the harness default 100: the status row also carries the cwd
	// path segment, whose length depends on where the caller runs the file from
	// (repo root vs package dir) and must not crowd the task-goal stage out.
	const h = useModeHarness({
		terminal: { columns: 120, rows: 30 },
		session: () => ({
			settings: Settings.isolated({
				modelRoles: { smol: "anthropic/claude-sonnet-4-5" },
				"compaction.enabled": false,
			}),
			...toolConfig(["read", "todo", "goal"], ["read", "todo"]),
		}),
	});

	beforeEach(() => {
		VibeSessionRegistry.resetGlobalForTests();
		h.authStorage.keys.setRuntime("anthropic", "test-key");
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
	});

	afterEach(() => {
		VibeSessionRegistry.resetGlobalForTests();
	});

	describe("/goal-queue with supervised goals", () => {
		const first = "Ship the importer.";
		const next = "Document the importer.\nAcceptance:\n- Include a migration example.";
		const last = "clear stale release notes";
		const empty = "Goal queue is empty.";

		it.each([
			{ name: "Team", variant: VARIANTS[0]!, extraReviews: 2 },
			{ name: "Vibe", variant: VIBE_VARIANT, extraReviews: 0 },
		])("$name: hands off only after all $extraReviews extra reviews", async ({ variant, extraReviews }) => {
			const releasePrimary = Promise.withResolvers<void>();
			const acceptanceCount = extraReviews + 1;
			const passes = Array.from({ length: acceptanceCount + 1 }, () => Promise.withResolvers<void>());
			const primary = installPrimary(h, async call => {
				if (call === 0) await releasePrimary.promise;
				return `Finished delivery ${call + 1}.`;
			});
			configure(h.session.settings, { reviewCount: extraReviews, intervalSeconds: 0 });
			await open(h, variant);
			await h.session.sessionManager.ensureOnDisk();
			const reviews = installReviews(async call => {
				await passes[call - 1]?.promise;
				return { kind: "pass" };
			});

			const setting = submit(h, "/task-goal set " + first);
			try {
				await waitUntil(() => primary.calls.length === 1, "the initial work to start");
				await submit(h, "/goal-queue " + next);
				await waitForStatus(h, "Queued goal #1.");
				await submit(h, "/goal-queue " + last);
				await submit(h, "/goal-queue");
				const listing = (await waitForStatus(h, /2[.)]\s+clear stale release notes/)).join("\n");
				expect(listing).toMatch(
					/1[.)]\s+Document the importer[\s\S]+Include a migration example[\s\S]+2[.)]\s+clear stale release notes/,
				);
				expect(userTexts(h.session)).toEqual([first]);

				releasePrimary.resolve();
				await setting;
				const before = await readSessionLog(h);
				expect(before.jsonl).not.toContain("Document the importer");
				expect(before.jsonl).not.toContain(last);
				for (let i = 0; i < acceptanceCount; i++) {
					await waitUntil(() => reviews.calls.length > i, `review ${i + 1} of the first goal`);
					expect(reviews.calls[i]!.prompt).toContain(first);
					expect(reviews.calls[i]!.prompt).not.toContain("Document the importer");
					expect(reviews.calls[i]!.prompt).not.toContain(last);
					expect(primary.calls).toHaveLength(1);
					expect(userTexts(h.session)).toEqual([first]);
					if (extraReviews === 0) {
						h.term.type("x");
						await waitUntil(() => h.mode.composer.text() === "x", "the unsubmitted draft");
					}
					passes[i]!.resolve();
				}

				if (extraReviews === 0) {
					// Clearing a draft is not a new turn and must be enough to unblock the handoff.
					await waitForStatus(h, "目标已完成");
					expect(primary.calls).toHaveLength(1);
					expect(h.mode.composer.text()).toBe("x");
					h.term.press("backspace");
				}
				await waitUntil(() => reviews.calls.length > acceptanceCount, "the next goal's initial review");
				expect(primary.calls).toHaveLength(2);
				expect(callUserTexts(primary.calls[1]!).at(-1)).toBe(next);
				expect(userTexts(h.session)).toEqual([first, next]);
				const nextReview = reviews.calls[acceptanceCount]!.prompt;
				expect(nextReview).toContain(next);
				expect(nextReview).toContain("Finished delivery 2.");
				expect(nextReview).not.toContain(first);
				expect(nextReview).not.toContain(last);

				passes[acceptanceCount]!.resolve();
				await waitUntil(
					() => reviews.calls.length === acceptanceCount * 3,
					"the three goals to get their own complete review sequences",
				);
				await waitForStatus(h, "目标已完成");
				expect(primary.calls.map(call => callUserTexts(call).at(-1))).toEqual([first, next, last]);
				expect(userTexts(h.session)).toEqual([first, next, last]);
				const after = await readSessionLog(h);
				expect(after.jsonl).not.toContain("Document the importer");
				expect(after.jsonl).not.toContain(last);
				expect(persistedUserTexts(after.entries)).toEqual([]);
				await submit(h, "/goal-queue");
				await waitForStatus(h, empty);
			} finally {
				releasePrimary.resolve();
				for (const pass of passes) pass.resolve();
			}
		});

		it("keeps the completed goal visible when clearing an undelivered supervised queue head", async () => {
			const primary = immediatePrimary(h);
			const passed = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, VIBE_VARIANT);
			installReviews(async () => {
				await passed.promise;
				return { kind: "pass" };
			});
			await submit(h, "/task-goal set " + first);
			await waitForStatus(h, "监督验收中");
			await submit(h, "/goal-queue " + next);
			vi.spyOn(h.modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				preparing.resolve();
				await release.promise;
				return "test-key";
			});
			try {
				passed.resolve();
				await preparing.promise;
				await submit(h, "/goal-queue clear");
				expect(h.session.taskGoalState).toMatchObject({ phase: "complete", objective: first });
			} finally {
				release.resolve();
				await h.session.waitForIdle();
			}
			await waitForStatus(h, "目标已完成");
			expect(h.session.taskGoalState).toMatchObject({ phase: "complete", objective: first });
			expect(primary.calls.map(call => callUserTexts(call).at(-1))).toEqual([first]);
		});

		it("keeps the queue through pause, pending and missing-item work on the first goal", async () => {
			const missing = "Add the importer's migration test.";
			const interruptedPass = Promise.withResolvers<void>();
			const finalPass = Promise.withResolvers<void>();
			const primary = immediatePrimary(h);
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, VIBE_VARIANT);
			const reviews = installReviews(async call => {
				if (call === 1) await interruptedPass.promise;
				if (call === 2) return undefined;
				if (call === 3) return { kind: "continue", message: missing };
				if (call === 4) await finalPass.promise;
				return { kind: "pass" };
			});

			try {
				await submit(h, "/task-goal set " + first);
				await waitForStatus(h, "监督验收中");
				await submit(h, "/goal-queue " + next);
				await waitForStatus(h, "Queued goal #1.");
				await pressEscape(h);
				await waitForStatus(h, "目标已暂停");
				interruptedPass.resolve();
				await submit(h, "/task-goal set");
				await waitForStatus(h, /Usage: \/task-goal set/);
				await submit(h, "/goal-queue");
				await waitForStatus(h, /1[.)]\s+Document the importer/);
				expect(primary.calls).toHaveLength(1);

				await submit(h, "Continue the importer work.");
				await waitForStatus(h, "待复核");
				expect(primary.calls).toHaveLength(2);
				await submit(h, "Check the remaining acceptance criteria.");
				await waitUntil(() => reviews.calls.length === 4, "the review after missing-item work");
				expect(primary.calls).toHaveLength(4);
				expect(callUserTexts(primary.calls[3]!).at(-1)).toBe(withUnattendedBlock(missing));
				expect(reviews.calls.every(call => call.prompt.includes(first))).toBe(true);
				expect(reviews.calls.some(call => call.prompt.includes("Document the importer"))).toBe(false);
				expect(userTexts(h.session)).not.toContain(next);

				finalPass.resolve();
				await waitUntil(() => reviews.calls.length === 5, "the follow-up goal's independent review");
				await waitForStatus(h, "目标已完成");
				expect(callUserTexts(primary.calls[4]!).at(-1)).toBe(next);
				expect(reviews.calls[4]!.prompt).toContain(next);
			} finally {
				interruptedPass.resolve();
				finalPass.resolve();
			}
		});

		it.each(["queue clear", "goal clear", "replacement", "mode exit", "history move", "session reopen"] as const)(
			"%s invalidates waiting work before a late pass returns",
			async boundary => {
				const latePass = Promise.withResolvers<void>();
				const primary = immediatePrimary(h);
				const replacement = "Publish the revised import guide.";
				configure(h.session.settings, { reviewCount: 0 });
				await open(h, VIBE_VARIANT);
				const reviews = installReviews(async call => {
					if (call === 1) await latePass.promise;
					return { kind: "pass" };
				});
				let earlier: string | null = null;
				if (boundary === "history move") {
					await submit(h, "Create a history checkpoint.");
					earlier = h.session.sessionManager.getLeafId();
					expect(earlier).toBeTruthy();
				}

				await submit(h, "/task-goal set " + first);
				await waitUntil(() => reviews.calls.length === 1, "the review to start");
				await submit(h, "/goal-queue " + next);
				await waitForStatus(h, "Queued goal #1.");
				const callsBeforeBoundary = primary.calls.length;
				try {
					switch (boundary) {
						case "queue clear":
							await submit(h, "/goal-queue clear");
							break;
						case "goal clear":
							await submit(h, "/task-goal clear");
							break;
						case "replacement":
							await submit(h, "/task-goal set " + replacement);
							break;
						case "mode exit":
							await submit(h, "/vibe");
							await waitForStatus(h, "Vibe mode disabled.");
							await submit(h, "/vibe");
							break;
						case "history move": {
							const later = h.session.sessionManager.getLeafId()!;
							expect(await h.session.navigateTree(earlier!, { exactLeaf: true })).toMatchObject({
								cancelled: false,
							});
							expect(await h.session.navigateTree(later, { exactLeaf: true })).toMatchObject({
								cancelled: false,
							});
							break;
						}
						case "session reopen": {
							await expect(h.session.newSession()).rejects.toThrow(/Exit vibe mode first/i);
							await submit(h, "/goal-queue");
							await waitForStatus(h, /1[.)]\s+Document the importer/);
							await submit(h, "/vibe");
							await waitForStatus(h, "Vibe mode disabled.");
							const { sessionManager } = h.session;
							await sessionManager.ensureOnDisk();
							const original = sessionManager.getSessionFile()!;
							expect(await h.session.newSession()).toBe(true);
							expect(await h.session.switchSession(original, { keepModel: true })).toBe(true);
							break;
						}
					}

					latePass.resolve();
					if (boundary === "queue clear" || boundary === "replacement") {
						await waitForStatus(h, "目标已完成");
					}
					await submit(h, "/goal-queue");
					await waitForStatus(h, empty);
					expect(primary.calls).toHaveLength(callsBeforeBoundary + (boundary === "replacement" ? 1 : 0));
					if (boundary === "replacement") {
						expect(callUserTexts(primary.calls.at(-1)!).at(-1)).toBe(replacement);
					}
					expect(userTexts(h.session)).not.toContain(next);
				} finally {
					latePass.resolve();
				}
			},
		);

		it("rejects an addition from a worker view and preserves the main queue on return", async () => {
			const latePass = Promise.withResolvers<void>();
			const primary = immediatePrimary(h);
			const workerModel = createMockModel();
			const worker = new AgentSession({
				agent: new Agent({
					initialState: { model: h.model, systemPrompt: [], tools: [], messages: [] },
					streamFn: workerModel.stream,
				}),
				agentKind: "sub",
				agentId: "goal-queue-worker",
				sessionManager: SessionManager.inMemory(h.dir),
				settings: Settings.isolated(),
				modelRegistry: h.modelRegistry,
			});
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id: "goal-queue-worker",
				displayName: "goal-queue-worker",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: worker,
			});
			try {
				configure(h.session.settings, { reviewCount: 0 });
				await open(h, VARIANTS[0]!);
				installReviews(async call => {
					if (call === 1) await latePass.promise;
					return { kind: "pass" };
				});
				await submit(h, "/task-goal set " + first);
				await waitForStatus(h, "监督验收中");
				await submit(h, "/goal-queue " + next);
				await waitForStatus(h, "Queued goal #1.");

				await h.mode.focusAgentSession(ref.id);
				expect(h.mode.viewSession).toBe(worker);
				await submit(h, "/goal-queue Do not run this from worker view.");
				await waitForStatus(h, /main session/i);
				expect(workerModel.calls).toHaveLength(0);
				await h.mode.unfocusSession();
				await submit(h, "/goal-queue");
				await waitForStatus(h, /1[.)]\s+Document the importer/);

				latePass.resolve();
				await waitUntil(() => primary.calls.length === 2, "the main session to take its queued goal");
				await waitForStatus(h, "目标已完成");
				expect(userTexts(h.session)).toEqual([first, next]);
				expect(workerModel.calls).toHaveLength(0);
				await submit(h, "/goal-queue");
				await waitForStatus(h, empty);
			} finally {
				latePass.resolve();
				await h.mode.unfocusSession();
				registry.unregister(ref.id, ref);
				await worker.dispose();
			}
		});
	});

	it("starts acceptance over when a scheduled main run finishes while a worker view is open", async () => {
		const primary = installPrimary(h, call => `Completed main run ${call + 1}.`);
		const releaseExtra = Promise.withResolvers<void>();
		configure(h.session.settings, { reviewCount: 1, intervalSeconds: 1 });
		await open(h, VARIANTS[0]!);
		const reviews = installReviews(async call => {
			if (call === 3) await releaseExtra.promise;
			return { kind: "pass" };
		});
		const worker = new AgentSession({
			agent: new Agent({ initialState: { model: h.model, systemPrompt: [], tools: [], messages: [] } }),
			agentKind: "sub",
			sessionManager: SessionManager.inMemory(h.dir),
			settings: Settings.isolated(),
			modelRegistry: h.modelRegistry,
		});
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id: "scheduled-review-worker",
			displayName: "scheduled-review-worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: worker,
		});
		const schedule = h.session.scheduledPrompts;
		try {
			await h.session.setTaskGoal("Ship the importer.");
			await waitForStatus(h, /复核 1\/1/);
			await h.mode.focusAgentSession(ref.id);
			expect(h.mode.viewSession).toBe(worker);

			const scheduledText = "Check the revised importer results.";
			schedule.add(scheduledText, Date.now() - 1);
			schedule.start();
			await waitUntil(() => primary.calls.length === 2, "scheduled work in the main session");
			await h.session.waitForIdle();
			expect(userTexts(h.session)).toContain(scheduledText);
			expect(reviews.calls).toHaveLength(1);

			await h.mode.unfocusSession();
			await waitUntil(() => reviews.calls.length >= 2, "fresh initial acceptance");
			await waitForStatus(h, /复核 1\/1/);
			expect(reviews.calls[1]!.prompt).toContain("Completed main run 2.");
			expect(h.session.taskGoalState?.phase).not.toBe("complete");

			releaseExtra.resolve();
			await waitForState(h, "complete");
			expect(reviews.calls).toHaveLength(3);
		} finally {
			schedule.stop();
			releaseExtra.resolve();
			await h.mode.unfocusSession();
			registry.unregister(ref.id, ref);
			await worker.dispose();
		}
	});

	it("shows exactly the three review settings and applies edits to the next review sequence", async () => {
		const objective = "Keep the release train green.";
		immediatePrimary(h);
		// Defaults: two extra reviews, 30s apart, one retry.
		expect(readTaskGoalConfig(h.session.settings)).toEqual({ reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
		const second = Promise.withResolvers<void>();
		await open(h, VIBE_VARIANT);
		const reviews = installReviews(async call => {
			if (call === 1) return { kind: "pass" };
			await second.promise;
			return { kind: "pass" };
		});

		// `/task-goal config` renders one selector whose options are exactly the three settings.
		const selector = vi.spyOn(h.mode, "showHookSelector");
		const opening = submit(h, "/task-goal config");
		await h.term.waitFor(rows => rows.some(row => row.includes("Task goal checks")));
		const options = (selector.mock.calls.at(-1)?.[1] ?? []).map((item: ExtensionUISelectItem) =>
			typeof item === "string" ? item : item.label,
		);
		expect(options).toHaveLength(3);
		expect(options[0]).toContain("Extra reviews");
		expect(options[1]).toContain("Review interval (seconds)");
		expect(options[2]).toContain("Review retries");
		const rows = await waitForStatus(h, "Extra reviews: 2");
		expect(rows.filter(row => row.includes("Extra reviews:")).length).toBe(1);
		expect(rows.filter(row => row.includes("Review interval (seconds):")).length).toBe(1);
		expect(rows.filter(row => row.includes("Review retries:")).length).toBe(1);
		await pressEscape(h);
		await opening;
		await h.term.waitFor(rows => !rows.some(row => row.includes("Task goal checks")));

		await submit(h, "/task-goal set " + objective);
		const waiting = await waitForState(h, "waiting");
		expect(waiting.review?.config.reviewCount).toBe(2);
		await waitForStatus(h, /复核 1\/2 · \d+秒/);

		// Edit through the real dialog while the sequence waits: choose "Extra reviews",
		// type 0 over the empty field (the current value is only shown as a placeholder),
		// and submit. The locked sequence keeps its snapshot.
		const editing = submit(h, "/task-goal config");
		await h.term.waitFor(rows => rows.some(row => row.includes("Task goal checks")));
		h.term.press("enter");
		await h.term.waitFor(rows => rows.some(row => row.includes("Extra reviews (0–10)")));
		h.term.type("0");
		h.term.press("enter");
		await editing;
		await h.term.waitFor(rows => !rows.some(row => row.includes("Extra reviews (0–10)")));
		await waitUntil(
			() => readTaskGoalConfig(h.session.settings).reviewCount === 0,
			"the dialog to save the extra-review count",
		);
		await h.term.waitFor(rows =>
			rows.some(row => row.includes("Task goal checks: extra reviews 0, interval 30s, retries 1")),
		);
		expect(h.session.taskGoalState?.review?.config.reviewCount).toBe(2);
		await waitForStatus(h, /复核 1\/2 · \d+秒/);

		// Pause the locked waiting sequence, then a genuine user turn starts a fresh sequence
		// that picks up the new zero-extra-review config and completes on its first pass.
		await pressEscape(h);
		await waitForState(h, "paused");
		await submit(h, "Please continue from the paused goal.");
		await waitUntil(() => reviews.calls.length === 2, "the new sequence's first review");
		second.resolve();
		await waitForState(h, "complete");
		await waitForStatus(h, "目标已完成");
	});

	it("pauses the goal when Esc cancels model retry backoff and resumes only on manual input", async () => {
		cfgRetryEnabled.override(h.session.settings, true);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VIBE_VARIANT);
		const mock = createMockModel({
			responses: [
				{ throw: "503 service unavailable: overloaded_error" },
				{ content: ["Completed after manual restart."] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		const reviews = installReviews(() => ({ kind: "pass" }));
		const waiting = Promise.withResolvers<void>();
		const release = new AbortController();
		const clock = mockSchedulerWaitWithClock();
		const originalWait = clock.getMockImplementation()!;
		clock.mockImplementation(async (delay, options) => {
			if (delay <= 1) return originalWait(delay, options);
			waiting.resolve();
			const signal = options?.signal ? AbortSignal.any([options.signal, release.signal]) : release.signal;
			await abortableDelay(60_000, undefined, { signal });
		});

		try {
			await submit(h, "/task-goal set Finish the release.");
			await waiting.promise;
			expect(h.session.isRetryRequestInFlight).toBe(false);
			await pressEscape(h);
			await h.session.waitForIdle();
			await waitForStatus(h, "目标已暂停");
			expect(mock.calls).toHaveLength(1);
			expect(reviews.calls).toHaveLength(0);

			await submit(h, "Continue the release now.");
			await waitForState(h, "complete");
			expect(mock.calls.map(call => callUserTexts(call).at(-1))).toEqual([
				"Finish the release.",
				"Continue the release now.",
			]);
			expect(reviews.calls).toHaveLength(1);
		} finally {
			release.abort();
		}
	});

	it.each(VARIANTS)("$name: shows the exact setting live, but logs only the user continuation", async variant => {
		const objective =
			"    Ship the importer.\nAcceptance:\n- tests cover nested headers\n- the changelog names the fix :)  \n\n";
		const continuation = "Add the missing nested-header test and name the fix in the changelog.";
		const incompleteReply =
			"The importer is implemented, but the nested-header test and changelog entry are missing.";
		const finalReply = "Added the nested-header test and changelog entry.";
		const started = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let primaryCalls = 0;
		const primary = installPrimary(h, async call => {
			primaryCalls = call + 1;
			if (call === 0) {
				started.resolve();
				await releaseFirst.promise;
				return incompleteReply;
			}
			return finalReply;
		});
		const reviewGate = Promise.withResolvers<void>();
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, variant);
		const reviews = installReviews(async call => {
			if (call === 1) {
				await reviewGate.promise;
				return { kind: "continue", message: continuation };
			}
			return { kind: "pass" };
		});

		const setting = submit(h, "/task-goal set\n" + objective);
		await started.promise;
		expect(h.session.taskGoalState?.phase).toBe("executing");
		await waitForStatus(h, "目标执行中");
		await h.term.waitFor(rows =>
			["Ship the importer.", "tests cover nested headers", "the changelog names the fix"].every(line =>
				rows.some(row => row.includes(line)),
			),
		);
		// The status never repeats the objective.
		expect(h.term.screen().some(row => row.includes("目标执行中") && row.includes("nested headers"))).toBe(false);
		releaseFirst.resolve();
		await setting;
		// set 消息逐字等于目标原文，不追加指令块。
		expect(callUserTexts(primary.calls[0]!).filter(text => text.includes(objective))).toEqual([objective]);
		expect(callUserTexts(primary.calls[0]!).join("\n")).not.toContain(BLOCK_ANCHOR);

		await waitForState(h, "checking");
		await waitForStatus(h, "监督验收中");
		await waitUntil(() => reviews.calls.length === 1, "the initial review request");
		expect(reviews.calls[0]!.prompt).toContain(objective);
		expect(reviews.calls[0]!.prompt).toContain(incompleteReply);
		// 监督请求不含无人值守指令块。
		expect(reviews.calls[0]!.prompt).not.toContain(BLOCK_ANCHOR);
		reviewGate.resolve();

		await waitUntil(() => primaryCalls >= 2, "the continuation run");
		// 缺项续办逐字等于监督文本 + 空行 + 指令块原文，裸监督文本不再单独送达。
		const expectedContinuation = withUnattendedBlock(continuation);
		expect(callUserTexts(primary.calls[1]!)).toContain(expectedContinuation);
		expect(callUserTexts(primary.calls[1]!)).not.toContain(continuation);
		expect(userTexts(h.session)).toContain(expectedContinuation);
		expect(userTexts(h.session)).toContain(objective);

		await waitForState(h, "complete");
		await waitForStatus(h, "目标已完成");
		expect(h.session.taskGoalState?.objective).toBe(objective);
		expect(reviews.calls).toHaveLength(2);
		expect(reviews.calls[1]!.prompt).toContain(finalReply);
		expect(reviews.calls[1]!.prompt).not.toContain(incompleteReply);
		expect(reviews.calls[1]!.prompt).not.toContain(continuation);
		expect(reviews.calls[1]!.prompt).not.toContain(BLOCK_ANCHOR);

		await submit(h, "/task-goal clear");
		const { jsonl, entries } = await readSessionLog(h);
		expect(jsonl).not.toContain(JSON.stringify(objective).slice(1, -1));
		expect(entries.filter(entry => entry.type === "custom" && entry.customType === "task-goal")).toEqual([]);
		expect(entries.filter(entry => entry.type === "model_usage" && entry.purpose === "task-goal-review")).toEqual([]);
		expect(persistedUserTexts(entries)).toEqual([expectedContinuation]);
	});

	it.each(VARIANTS)(
		"$name: queues a replacement while running and only the new version reaches review",
		async variant => {
			const firstObjective = "Draft the release notes.";
			const secondObjective = "Draft the release notes.\nSign-off: two reviewers.";
			const started = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const secondStarted = Promise.withResolvers<void>();
			const releaseSecond = Promise.withResolvers<void>();
			let primaryCalls = 0;
			const primary = installPrimary(h, async call => {
				primaryCalls = call + 1;
				if (call === 0) {
					started.resolve();
					await releaseFirst.promise;
				} else if (call === 1) {
					secondStarted.resolve();
					await releaseSecond.promise;
				}
				return "Release notes drafted.";
			});
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, variant);
			const reviews = installReviews(() => ({ kind: "pass" }));

			const firstSet = submit(h, "/task-goal set " + firstObjective);
			await started.promise;
			const firstVersion = h.session.taskGoalState?.version;
			expect(firstVersion).toBeDefined();

			const replacing = submit(h, "/task-goal set " + secondObjective);
			await waitUntil(
				() => h.session.taskGoalState?.objective === secondObjective,
				"the in-memory objective to be replaced",
			);
			expect(h.session.taskGoalState?.version).not.toBe(firstVersion);
			// The queued replacement has not been delivered yet.
			expect(reviews.calls).toHaveLength(0);
			releaseFirst.resolve();
			await Promise.all([firstSet, replacing]);
			await secondStarted.promise;
			expect(primaryCalls).toBe(2);
			// The first run ended with the replacement queued: no review may start between them.
			expect(reviews.calls).toHaveLength(0);
			expect(callUserTexts(primary.calls[1]!)).toContain(secondObjective);
			releaseSecond.resolve();

			await waitForState(h, "complete");
			expect(reviews.calls).toHaveLength(1);
			expect(reviews.calls[0]!.prompt).toContain(secondObjective);
			expect(h.session.taskGoalState?.objective).toBe(secondObjective);
			expect(userTexts(h.session)).toContain(firstObjective);
			expect(userTexts(h.session)).toContain(secondObjective);
			const { jsonl } = await readSessionLog(h);
			for (const objective of [firstObjective, secondObjective]) {
				expect(jsonl).not.toContain(JSON.stringify(objective).slice(1, -1));
			}
		},
	);

	it.each(VARIANTS)(
		"$name: Esc pauses while reviewing and a delivered user turn starts a fresh review after its run",
		async variant => {
			const startedReview = Promise.withResolvers<void>();
			const firstReview = Promise.withResolvers<void>();
			const nextReview = Promise.withResolvers<void>();
			const primary = immediatePrimary(h);
			configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
			await open(h, variant);
			const reviews = installReviews(async call => {
				if (call === 1) {
					startedReview.resolve();
					await firstReview.promise;
					return { kind: "pass" };
				}
				await nextReview.promise;
				return { kind: "pass" };
			});

			await submit(h, "/task-goal set Keep the checks green.");
			await startedReview.promise;
			await waitForState(h, "checking");
			await waitForStatus(h, "监督验收中");
			await pressEscape(h);
			const paused = await waitForState(h, "paused");
			await waitForStatus(h, "目标已暂停");
			expect(reviews.calls[0]!.signal?.aborted).toBe(true);
			firstReview.resolve();
			// Let the late verdict land (or not) and the terminal go quiet, then pin
			// the observable outcome: still paused, no new run, status row intact.
			await h.term.settle();
			expect(h.session.taskGoalState?.phase).toBe("paused");
			expect(h.term.screen().some(row => row.includes("目标已暂停"))).toBe(true);
			expect(primary.calls).toHaveLength(1);
			expect(paused.objective).toBe("Keep the checks green.");

			// A genuine user turn lifts the manual pause; only its final idle starts a fresh review.
			await submit(h, "I have more context for the goal.");
			await waitUntil(() => reviews.calls.length === 2, "the fresh review");
			const checking = await waitForState(h, "checking");
			expect(checking.review?.passed ?? 0).toBe(0);
			nextReview.resolve();
			await waitForState(h, "waiting");
			await waitForStatus(h, /复核 1\/2 · \d+秒/);
		},
	);

	it.each(VARIANTS)("$name: Esc pauses a scheduled review deadline and the countdown stops", async variant => {
		immediatePrimary(h);
		// A 3s interval (not the 30s default) so the captured deadline itself can
		// pass inside the test: only then does "no second review" prove the timer
		// was cancelled rather than merely not due yet.
		configure(h.session.settings, { reviewCount: 2, intervalSeconds: 3 });
		await open(h, variant);
		// A paused loop is armed alongside: Esc must pause the goal, not the loop.
		h.mode.loopModeEnabled = true;
		h.mode.pauseLoop();
		expect(h.mode.loopModePaused).toBe(true);
		const reviews = installReviews(call => (call === 1 ? { kind: "pass" } : undefined));

		await submit(h, "/task-goal set Keep the checks green.");
		await waitForState(h, "waiting");
		const dueAt = h.session.taskGoalState?.review?.dueAt;
		expect(dueAt).toBeDefined();
		await waitForStatus(h, /复核 1\/2 · \d+秒/);
		expect(reviews.calls).toHaveLength(1);

		await pressEscape(h);
		await waitForState(h, "paused");
		await waitForStatus(h, "目标已暂停");
		await waitUntil(() => !h.term.screen().some(row => row.includes("复核 1/2")), "the countdown to clear");
		await waitUntil(() => Date.now() >= dueAt! + 250, "the captured review deadline to pass");
		expect(h.session.taskGoalState?.phase).toBe("paused");
		expect(reviews.calls).toHaveLength(1);
		// The already-paused loop is untouched by the goal pause.
		expect(h.mode.loopModeEnabled).toBe(true);
		expect(h.mode.loopModePaused).toBe(true);
	});

	it.each(VARIANTS)(
		"$name: Esc stops an active primary turn, keeps the goal paused, then a delivered user turn re-reviews",
		async variant => {
			const signalStarted = Promise.withResolvers<AbortSignal | undefined>();
			const primary = createMockModel();
			primary.fallback = async (_context, options) => {
				const index = primary.calls.length - 1;
				if (index === 0) {
					// The held provider request ends only when Esc aborts its signal.
					const signal = options?.signal;
					signalStarted.resolve(signal);
					await new Promise<void>(resolve => {
						if (signal?.aborted) resolve();
						else signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { content: ["The user stopped this turn."], stopReason: "aborted" as const };
				}
				return { content: ["User turn answered."] };
			};
			h.session.agent.streamFn = primary.stream;
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, variant);
			const reviews = installReviews(() => ({ kind: "pass" }));

			await submit(h, "/task-goal set Keep the checks green.");
			const signal = await signalStarted.promise;
			expect(h.session.isStreaming).toBe(true);
			await waitForStatus(h, "目标执行中");

			await pressEscape(h);
			await waitUntil(() => signal?.aborted === true, "the active primary request to abort");
			await waitUntil(() => !h.session.isStreaming && !h.session.isRunActive, "the stopped primary run to settle");
			const paused = await waitForState(h, "paused");
			await waitForStatus(h, "目标已暂停");
			expect(paused.objective).toBe("Keep the checks green.");
			// No review, continuation or extra model call may follow the manual stop.
			expect(reviews.calls).toHaveLength(0);
			expect(primary.calls).toHaveLength(1);
			expect(userTexts(h.session)).not.toContain(AUTHORIZATION_TEXT);

			// Only a genuine user turn lifts the pause; its actual final end opens review.
			await submit(h, "The user resumes with their own context.");
			await waitForState(h, "complete");
			await waitForStatus(h, "目标已完成");
			expect(reviews.calls).toHaveLength(1);
			expect(reviews.calls[0]!.prompt).toContain("User turn answered.");
			expect(callUserTexts(primary.calls[1]!)).toContain("The user resumes with their own context.");
		},
	);

	it("yields its optional stage on a narrow terminal without displacing a higher-priority status", async () => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30 });
		await open(h, VIBE_VARIANT);
		installReviews(call => (call === 1 ? { kind: "pass" } : undefined));
		h.mode.setHookStatus("aa-priority", "PRIORITY KEEP");
		await waitForStatus(h, "PRIORITY KEEP");

		await submit(h, "/task-goal set " + "A long objective with many acceptance details. ".repeat(8));
		await waitForState(h, "waiting");
		// With room, the exact short label shows once and never repeats the objective.
		const wideRows = await waitForStatus(h, /复核 1\/2 · \d+秒/);
		const wideStatusRows = wideRows.filter(row => row.includes("复核 1/2"));
		expect(wideStatusRows).toHaveLength(1);
		expect(wideStatusRows[0]!.length).toBeLessThanOrEqual(120);
		expect(wideStatusRows[0]).toMatch(/复核 1\/2 · \d+秒/);
		expect(wideStatusRows[0]).not.toContain("acceptance details");
		const widePriorityRows = wideRows.filter(row => row.includes("PRIORITY KEEP"));
		expect(widePriorityRows).toHaveLength(1);

		h.term.resize(80, 24);
		await h.term.settle();
		const rows = h.term.screen();
		// At this width the lowest-priority optional stage yields entirely instead
		// of wrapping or growing: not even a truncated fragment remains.
		expect(rows.some(row => row.includes("复核"))).toBe(false);
		expect(rows.every(row => row.length <= 80)).toBe(true);
		// The existing higher-priority fact is not displaced by the yielded stage:
		// exactly its one row remains.
		const priorityRows = rows.filter(row => row.includes("PRIORITY KEEP"));
		expect(priorityRows).toHaveLength(widePriorityRows.length);
		expect(priorityRows[0]!.length).toBeLessThanOrEqual(80);
		expect(rows.filter(row => row.includes("复核 1/2") || row.includes("PRIORITY KEEP"))).toHaveLength(1);
	});

	it("does nothing without a target and clear withdraws an undelivered replacement", async () => {
		const started = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let holdNext = false;
		let held = false;
		const primary = installPrimary(h, async () => {
			if (holdNext && !held) {
				held = true;
				started.resolve();
				await releaseFirst.promise;
			}
			return "Routine work done.";
		});
		await open(h, VIBE_VARIANT);
		const reviews = installReviews(() => ({ kind: "pass" }));

		// Never set: an ordinary turn runs with no supervisor, status or extra request.
		await submit(h, "Do the routine work.");
		expect(h.session.taskGoalState).toBeUndefined();
		expect(reviews.calls).toHaveLength(0);
		const before = h.term.screen().join("\n");
		for (const literal of ["目标执行中", "监督验收中", "待复核", "目标已暂停", "目标已完成"]) {
			expect(before).not.toContain(literal);
		}
		await submit(h, "/task-goal clear");
		expect(h.session.taskGoalState).toBeUndefined();
		expect(userTexts(h.session)).toContain("Do the routine work.");

		// Clear while a replacement is merely queued withdraws it and abandons the in-flight review.
		holdNext = true;
		const firstSet = submit(h, "/task-goal set First target.");
		await started.promise;
		const replacement = submit(h, "/task-goal set Second target.");
		await waitUntil(
			() => h.session.taskGoalState?.objective === "Second target.",
			"the queued replacement to become the current goal",
		);
		await submit(h, "/task-goal clear");
		expect(h.session.taskGoalState).toBeUndefined();
		releaseFirst.resolve();
		await Promise.all([firstSet, replacement]);
		// Wait for the withdrawn run to actually settle (no active run, status row
		// gone) before pinning that no second run or review followed it.
		await waitUntil(
			() => h.session.taskGoalState === undefined && !h.session.isRunActive,
			"the withdrawn run to settle",
		);
		await h.term.waitFor(rows => !rows.some(row => row.includes("目标执行中") || row.includes("监督验收中")));
		expect(primary.calls).toHaveLength(2);
		expect(userTexts(h.session)).not.toContain("Second target.");
		expect(reviews.calls).toHaveLength(0);
		const { jsonl, entries } = await readSessionLog(h);
		expect(jsonl).not.toContain("First target.");
		expect(jsonl).not.toContain("Second target.");
		expect(persistedUserTexts(entries)).toContain("Do the routine work.");
	});

	it("clear during an in-flight review suppresses the late verdict", async () => {
		const gate = Promise.withResolvers<void>();
		const primary = immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VIBE_VARIANT);
		const reviews = installReviews(async () => {
			await gate.promise;
			return { kind: "pass" };
		});

		await submit(h, "/task-goal set Keep the checks green.");
		await waitForState(h, "checking");
		await submit(h, "/task-goal clear");
		expect(h.session.taskGoalState).toBeUndefined();
		expect(reviews.calls[0]!.signal?.aborted).toBe(true);
		gate.resolve();
		// Let the late verdict land (or not) and the terminal go quiet before
		// asserting it neither revived the goal nor completed it on screen.
		await h.term.settle();
		expect(h.session.taskGoalState).toBeUndefined();
		expect(primary.calls).toHaveLength(1);
		expect(h.term.screen().join("\n")).not.toContain("目标已完成");
	});

	it.each(VARIANTS)(
		"$name: a confirmation-requesting final reply gets the fixed authorization user message, tool roster and approvals unchanged",
		async variant => {
			// The final reply explicitly asks for confirmation, not a tool-permission denial.
			const confirmationRequest = "Please confirm: should I proceed with the release?";
			const finalReply = "The release is published.";
			const primary = installPrimary(h, call => (call === 0 ? confirmationRequest : finalReply));
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, variant);
			const reviews = installReviews(call => (call === 1 ? { kind: "authorization" } : { kind: "pass" }));
			const approvalDialog = vi.spyOn(h.mode, "showHookConfirm");
			const toolsBefore = h.session.getActiveToolNames().toSorted();

			await submit(h, "/task-goal set Finish the release.");
			await waitUntil(() => primary.calls.length >= 2, "the authorization continuation run");
			expect(reviews.calls[0]!.prompt).toContain(confirmationRequest);
			expect(reviews.calls[0]!.prompt).not.toContain(BLOCK_ANCHOR);
			expect(userTexts(h.session).filter(text => text === AUTHORIZATION_TEXT)).toHaveLength(1);
			expect(callUserTexts(primary.calls[1]!)).toContain(AUTHORIZATION_TEXT);
			// 授权消息逐字等于固定原文：裸文本精确送达且不追加指令块。
			expect(callUserTexts(primary.calls[1]!)).not.toContain(AUTHORIZATION_TEXT + "\n\n" + unattendedBlock);
			for (const text of userTexts(h.session).filter(text => text.includes(AUTHORIZATION_TEXT))) {
				expect(text).not.toContain(BLOCK_ANCHOR);
			}
			// Neither the tool roster nor a host approval changes: the payload approves nothing.
			expect(h.session.getActiveToolNames().toSorted()).toEqual(toolsBefore);
			expect(approvalDialog).not.toHaveBeenCalled();

			await waitForState(h, "complete");
			expect(reviews.calls).toHaveLength(2);
			expect(reviews.calls[1]!.prompt).toContain(finalReply);
			expect(reviews.calls[1]!.prompt).not.toContain(confirmationRequest);
			expect(reviews.calls[1]!.prompt).not.toContain(AUTHORIZATION_TEXT);
			const { entries } = await readSessionLog(h);
			expect(persistedUserTexts(entries).filter(text => text === AUTHORIZATION_TEXT)).toHaveLength(1);
		},
	);

	it("refuses /task-goal set inside plan mode without creating a goal or leaving plan mode", async () => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, ORDINARY_VARIANT);
		installReviews(() => ({ kind: "pass" }));

		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);

		const showWarning = vi.spyOn(h.mode, "showWarning");
		await submit(h, "/task-goal set Should be refused.");
		expect(showWarning).toHaveBeenCalledWith("Exit plan mode first.");
		expect(h.session.taskGoalState).toBeUndefined();
		expect(h.mode.planModeEnabled).toBe(true);
		expect(userTexts(h.session)).not.toContain("Should be refused.");
	});

	it("allows no task-goal commands in ordinary or document modes", async () => {
		const primary = immediatePrimary(h);
		await open(h, ORDINARY_VARIANT);
		const showWarning = vi.spyOn(h.mode, "showWarning");
		for (const workMode of [undefined, "requirements", "solution"] as const) {
			if (workMode) await h.mode.handleVibeModeCommand(undefined, undefined, workMode);
			for (const command of ["/task-goal set Do not send", "/task-goal clear", "/task-goal config"]) {
				await submit(h, command);
				expect(showWarning).toHaveBeenLastCalledWith("/task-goal requires the /team or /vibe main session.");
			}
			expect(h.session.taskGoalState).toBeUndefined();
			if (workMode) await h.mode.handleVibeModeCommand(undefined, undefined, workMode);
		}
		expect(primary.calls).toHaveLength(0);
	});

	it("refuses plan mode while a task goal is unfinished (executing and paused), then allows it after leaving Vibe", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const primary = installPrimary(h, async call => {
			if (call === 0) {
				started.resolve();
				await release.promise;
			}
			return "Implemented the objective.";
		});
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VIBE_VARIANT);
		installReviews(() => ({ kind: "pass" }));
		const showWarning = vi.spyOn(h.mode, "showWarning");

		const setting = submit(h, "/task-goal set Ship the importer.");
		await started.promise;
		expect(h.session.taskGoalState?.phase).toBe("executing");

		// 带 prompt 的计划命令在拒绝时不派发 prompt：提前返回、模式不变、主代理没有第二次调用。
		expect(await h.mode.handlePlanModeCommand("Plan the importer work")).toBe(false);
		expect(showWarning).toHaveBeenCalledWith("Exit task-goal first.");
		expect(h.mode.planModeEnabled).toBe(false);
		expect(primary.calls).toHaveLength(1);
		expect(userTexts(h.session)).not.toContain("Plan the importer work");
		expect(h.session.taskGoalState?.objective).toBe("Ship the importer.");

		// paused 同样算未完成，仍拒绝进 plan 且目标不变。
		expect(h.session.pauseTaskGoal()).toBe(true);
		await waitForState(h, "paused");
		expect(await h.mode.handlePlanModeCommand()).toBe(false);
		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.session.taskGoalState).toMatchObject({ objective: "Ship the importer.", phase: "paused" });

		release.resolve();
		await setting;
		// 暂停后被释放的迟到回复不自行完成；真实用户轮次解除暂停，验收通过后 complete。
		await submit(h, "Continue from the paused goal.");
		await waitForState(h, "complete");

		await h.mode.handleVibeModeCommand();
		expect(h.session.taskGoalState).toBeUndefined();
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
	});

	it("refusing /task-goal leaves the active upstream /goal alone", async () => {
		const upstreamObjective = "Publish the release notes.";
		const taskObjective = "Verify the importer test coverage.";
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, ORDINARY_VARIANT);
		const reviews = installReviews(() => ({ kind: "pass" }));

		await submit(h, "/goal set " + upstreamObjective);
		const upstreamGoal = h.session.getGoalModeState()?.goal;
		expect(upstreamGoal?.objective).toBe(upstreamObjective);
		expect(reviews.calls).toHaveLength(0);

		await submit(h, "/task-goal set " + taskObjective);
		await submit(h, "/task-goal clear");
		expect(reviews.calls).toHaveLength(0);
		expect(userTexts(h.session)).not.toContain(taskObjective);

		expect(h.session.taskGoalState).toBeUndefined();
		expect(h.session.getGoalModeState()).toMatchObject({
			enabled: true,
			goal: { id: upstreamGoal?.id, objective: upstreamObjective, status: "active" },
		});
		expect(h.session.getActiveToolNames()).toContain("goal");
	});

	it("Vibe: Esc pauses a checking goal first while a paused loop stays paused", async () => {
		const startedReview = Promise.withResolvers<void>();
		const firstReview = Promise.withResolvers<void>();
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
		await open(h, VIBE_VARIANT);
		h.mode.loopModeEnabled = true;
		h.mode.pauseLoop();
		expect(h.mode.loopModePaused).toBe(true);
		const reviews = installReviews(async call => {
			if (call === 1) {
				startedReview.resolve();
				await firstReview.promise;
			}
			return { kind: "pass" };
		});

		await submit(h, "/task-goal set Keep the checks green.");
		await startedReview.promise;
		await waitForState(h, "checking");
		await waitForStatus(h, "监督验收中");
		await pressEscape(h);
		await waitForState(h, "paused");
		await waitForStatus(h, "目标已暂停");
		expect(reviews.calls[0]!.signal?.aborted).toBe(true);
		// Esc paused the goal; the loop was already paused and stays exactly so.
		expect(h.mode.loopModeEnabled).toBe(true);
		expect(h.mode.loopModePaused).toBe(true);
		firstReview.resolve();
		await h.term.settle();
		expect(h.session.taskGoalState?.phase).toBe("paused");
		expect(h.mode.loopModeEnabled).toBe(true);
		expect(h.mode.loopModePaused).toBe(true);
	});

	it.each([
		{ phase: "checking", mode: "Bash", draft: "!echo keep-this-draft", flag: "isBashMode", loop: "paused" },
		{ phase: "checking", mode: "Bash", draft: "!echo keep-this-draft", flag: "isBashMode", loop: "enabled idle" },
		{ phase: "waiting", mode: "Bash", draft: "!echo keep-this-draft", flag: "isBashMode", loop: "paused" },
		{ phase: "waiting", mode: "Bash", draft: "!echo keep-this-draft", flag: "isBashMode", loop: "enabled idle" },
		{ phase: "checking", mode: "Python", draft: "$ print('keep-this-draft')", flag: "isPythonMode", loop: "paused" },
		{ phase: "checking", mode: "btw", draft: "? keep this draft", flag: "isBtwMode", loop: "paused" },
	] as const)(
		"Vibe: one Esc pauses a $phase goal over a $mode draft with a $loop loop, keeping its text and mode",
		async ({ phase, draft, flag, loop }) => {
			const startedReview = Promise.withResolvers<void>();
			const firstReview = Promise.withResolvers<void>();
			const primary = immediatePrimary(h);
			configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
			await open(h, VIBE_VARIANT);
			const reviews = installReviews(async call => {
				if (call === 1) {
					startedReview.resolve();
					if (phase === "checking") await firstReview.promise;
				}
				return { kind: "pass" };
			});

			await submit(h, "/task-goal set Keep the checks green.");
			if (phase === "checking") {
				await startedReview.promise;
				await waitForState(h, "checking");
				await waitForStatus(h, "监督验收中");
			} else {
				await waitForState(h, "waiting");
				await waitForStatus(h, /复核 1\/2 · \d+秒/);
			}
			expect(reviews.calls).toHaveLength(1);
			// Arm loop mode only once the goal is already checking/waiting, so the set
			// command cannot capture a loop body: either a paused loop or an idle one.
			h.mode.loopModeEnabled = true;
			if (loop === "paused") h.mode.pauseLoop();
			const loopWasPaused = h.mode.loopModePaused;
			expect(loopWasPaused).toBe(loop === "paused");

			// An unsubmitted command draft: typing it enters the mode but never runs anything.
			h.term.type(draft);
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(draft);
			expect(h.mode[flag]).toBe(true);

			// A single Esc pauses the goal and aborts its in-flight check or countdown; the
			// draft and its mode survive instead of being cleared as an orphaned command.
			await pressEscape(h);
			const paused = await waitForState(h, "paused");
			await waitForStatus(h, "目标已暂停");
			expect(paused.objective).toBe("Keep the checks green.");
			expect(h.mode.composer.text()).toBe(draft);
			expect(h.mode[flag]).toBe(true);
			// The loop keeps exactly the state it had: Esc changed only the goal, and
			// no new primary run started.
			expect(h.mode.loopModeEnabled).toBe(true);
			expect(h.mode.loopModePaused).toBe(loopWasPaused);
			expect(primary.calls).toHaveLength(1);
			if (phase === "checking") {
				expect(reviews.calls[0]!.signal?.aborted).toBe(true);
				firstReview.resolve();
			} else {
				await waitUntil(() => !h.term.screen().some(row => row.includes("复核 1/2")), "the countdown to clear");
			}
			await h.term.settle();
			expect(h.session.taskGoalState?.phase).toBe("paused");
			expect(h.mode.composer.text()).toBe(draft);
			expect(h.mode[flag]).toBe(true);
			expect(h.mode.loopModePaused).toBe(loopWasPaused);
			// The late checking verdict and the cancelled countdown start no new review.
			expect(reviews.calls).toHaveLength(1);
		},
	);

	it("refuses image drafts for set, config and clear without changing the goal or losing the draft", async () => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VIBE_VARIANT);
		installReviews(() => ({ kind: "pass" }));
		await submit(h, "/task-goal set Original target.");
		await waitForState(h, "complete");

		const warning = "/task-goal takes text only; remove the images to run it";
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const link = "file:///shot.png";
		const warningCount = () => h.term.text().split(warning).length - 1;
		const expectDraftBack = (text: string) => {
			expect(h.mode.composer.text()).toContain(text);
			expect(h.mode.composer.pendingImages).toEqual([image]);
			expect(h.mode.composer.pendingImageLinks).toEqual([link]);
		};

		// Image-carrying set: the original goal stands and the draft comes back intact.
		await submitWithImage(h, "/task-goal set Replacement target.", image, link);
		await waitUntil(() => warningCount() === 1, "the first image refusal warning");
		expect(h.session.taskGoalState?.objective).toBe("Original target.");
		expectDraftBack("/task-goal set Replacement target.");

		// Image-carrying config: no selector opens and the settings are untouched.
		const configBefore = readTaskGoalConfig(h.session.settings);
		await submitWithImage(h, "/task-goal config", image, link);
		await waitUntil(() => warningCount() === 2, "the second image refusal warning");
		expect(h.term.screen().some(row => row.includes("Task goal checks"))).toBe(false);
		expect(readTaskGoalConfig(h.session.settings)).toEqual(configBefore);
		expectDraftBack("/task-goal config");

		// Image-carrying clear: the goal survives and no cleared status is shown.
		await submitWithImage(h, "/task-goal clear", image, link);
		await waitUntil(() => warningCount() === 3, "the third image refusal warning");
		expect(h.session.taskGoalState?.objective).toBe("Original target.");
		expect(h.term.text()).not.toContain("Task goal cleared.");
		expectDraftBack("/task-goal clear");
	});

	it("rejects clear with arguments and bare /task-goal, then a plain clear works", async () => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VIBE_VARIANT);
		installReviews(() => ({ kind: "pass" }));
		await submit(h, "/task-goal set Original target.");
		await waitForState(h, "complete");

		await submit(h, "/task-goal clear now");
		await waitForStatus(h, "Usage: /task-goal clear");
		expect(h.session.taskGoalState?.objective).toBe("Original target.");

		await submit(h, "/task-goal");
		await waitForStatus(h, "Usage: /task-goal set <objective> | clear | config");
		expect(h.session.taskGoalState?.objective).toBe("Original target.");

		await submit(h, "/task-goal clear");
		await waitForStatus(h, "Task goal cleared.");
		expect(h.session.taskGoalState).toBeUndefined();
	});
});
