/**
 * Contracts: `/task-goal` in the interactive terminal.
 *
 * One observable user contract — set a multiline objective, let the primary run finish,
 * independently review it, deliver a queued `user` continuation, clear/pause, and recover
 * after a genuine user turn — runs unchanged in ordinary, Team and Vibe sessions. The
 * terminal renders exactly one short Chinese phase row, never the objective, and its
 * config dialog exposes only the three review settings. Review requests are driven
 * through the real `@smol` side-request seam (`instrumentedCompleteSimple`) so timing,
 * persistence and message roles are exercised end to end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockCall, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionUISelectItem } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	TASK_GOAL_AUTHORIZATION,
	type TaskGoalConfig,
	type TaskGoalPhase,
	type TaskGoalVerdict,
} from "@oh-my-pi/pi-coding-agent/session/task-goal";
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
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { pressKey } from "./helpers/mode-terminal";
import { type ModeHarness, useModeHarness } from "./helpers/tcodingagen19";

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

/** Real tool wiring for the ordinary/Team/Vibe variants; the review itself never uses tools. */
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

const VARIANTS: readonly Variant[] = [
	{ name: "ordinary", enter: async () => {} },
	{ name: "Team", enter: h => h.mode.handleVibeModeCommand(undefined, undefined, "team").then(() => {}) },
	{ name: "Vibe", enter: h => h.mode.handleVibeModeCommand().then(() => {}) },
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
	while (!predicate()) {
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

/** Open the mode, activate the variant, and enable supervision as the terminal attach does. */
async function open(h: ModeHarness, variant: Variant): Promise<void> {
	await h.mode.init({ suppressWelcomeIntro: true });
	await variant.enter(h);
	h.session.enableTaskGoal();
}

/** Queue a composer submission (slash command or plain prompt) and resolve when it settles. */
function submit(h: ModeHarness, text: string): Promise<void> {
	const { mode } = h;
	mode.composer.setText(text);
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

async function pressEscape(h: ModeHarness): Promise<void> {
	h.term.press("escape");
	await h.term.settle();
}

describe("InteractiveMode /task-goal", () => {
	const h = useModeHarness({
		session: () => ({
			settings: Settings.isolated({
				modelRoles: { smol: "anthropic/claude-sonnet-4-5" },
				"compaction.enabled": false,
			}),
			...toolConfig(["read", "todo"]),
		}),
	});

	beforeEach(() => {
		VibeSessionRegistry.resetGlobalForTests();
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
	});

	afterEach(() => {
		VibeSessionRegistry.resetGlobalForTests();
	});

	it("shows exactly the three review settings and applies edits to the next review sequence", async () => {
		const objective = "Keep the release train green.";
		immediatePrimary(h);
		// Defaults: two extra reviews, 30s apart, one retry.
		expect(readTaskGoalConfig(h.session.settings)).toEqual({ reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
		const second = Promise.withResolvers<void>();
		await open(h, VARIANTS[0]!);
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
		await waitUntil(() => reviews.calls.length === 2, "the restored first review");
		second.resolve();
		await waitForState(h, "complete");
		await waitForStatus(h, "目标已完成");
	});

	it.each(VARIANTS)(
		"$name: keeps the objective verbatim and runs review → user continuation → completion",
		async variant => {
			const objective =
				"Ship the importer.\nAcceptance:\n- tests cover nested headers\n- the changelog names the fix";
			const continuation = "Add the missing nested-header test and name the fix in the changelog.";
			const started = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			let primaryCalls = 0;
			const primary = installPrimary(h, async call => {
				primaryCalls = call + 1;
				if (call === 0) {
					started.resolve();
					await releaseFirst.promise;
				}
				return "Implemented the objective.";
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

			const setting = submit(h, "/task-goal set " + objective);
			await started.promise;
			expect(h.session.taskGoalState?.phase).toBe("executing");
			await waitForStatus(h, "目标执行中");
			// The status never repeats the objective.
			expect(h.term.screen().some(row => row.includes("目标执行中") && row.includes("nested headers"))).toBe(false);
			releaseFirst.resolve();
			await setting;
			expect(callUserTexts(primary.calls[0]!)).toContain(objective);

			await waitForState(h, "checking");
			await waitForStatus(h, "监督验收中");
			expect(reviews.calls).toHaveLength(1);
			expect(reviews.calls[0]!.prompt).toContain(objective);
			expect(reviews.calls[0]!.prompt).toContain("Implemented the objective.");
			reviewGate.resolve();

			await waitUntil(() => primaryCalls >= 2, "the continuation run");
			expect(callUserTexts(primary.calls[1]!)).toContain(continuation);
			expect(userTexts(h.session)).toContain(continuation);
			expect(userTexts(h.session)).toContain(objective);

			await waitForState(h, "complete");
			await waitForStatus(h, "目标已完成");
			expect(h.session.taskGoalState?.objective).toBe(objective);
		},
	);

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
				"the replacement objective to persist",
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
		},
	);

	it.each(VARIANTS)(
		"$name: Esc pauses while reviewing and a delivered user turn restores the first review after its run",
		async variant => {
			const startedReview = Promise.withResolvers<void>();
			const firstReview = Promise.withResolvers<void>();
			const restoredReview = Promise.withResolvers<void>();
			const primary = immediatePrimary(h);
			configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
			await open(h, variant);
			const reviews = installReviews(async call => {
				if (call === 1) {
					startedReview.resolve();
					await firstReview.promise;
					return { kind: "pass" };
				}
				await restoredReview.promise;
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
			await Bun.sleep(60);
			expect(h.session.taskGoalState?.phase).toBe("paused");
			expect(primary.calls).toHaveLength(1);
			expect(paused.objective).toBe("Keep the checks green.");

			// A genuine user turn lifts the manual pause; only its final idle starts a fresh review.
			await submit(h, "I have more context for the goal.");
			await waitUntil(() => reviews.calls.length === 2, "the restored review");
			await waitForState(h, "checking");
			const restored = h.session.taskGoalState!;
			expect(restored.review?.passed ?? 0).toBe(0);
			restoredReview.resolve();
			await waitForState(h, "waiting");
			await waitForStatus(h, /复核 1\/2 · \d+秒/);
		},
	);

	it.each(VARIANTS)("$name: Esc pauses a scheduled review deadline and the countdown stops", async variant => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30 });
		await open(h, variant);
		const reviews = installReviews(call => (call === 1 ? { kind: "pass" } : undefined));

		await submit(h, "/task-goal set Keep the checks green.");
		await waitForState(h, "waiting");
		await waitForStatus(h, /复核 1\/2 · \d+秒/);
		expect(reviews.calls).toHaveLength(1);

		await pressEscape(h);
		await waitForState(h, "paused");
		await waitForStatus(h, "目标已暂停");
		await waitUntil(() => !h.term.screen().some(row => row.includes("复核 1/2")), "the countdown to clear");
		await Bun.sleep(1_100);
		expect(h.session.taskGoalState?.phase).toBe("paused");
		expect(reviews.calls).toHaveLength(1);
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
			expect(userTexts(h.session)).not.toContain(TASK_GOAL_AUTHORIZATION);

			// Only a genuine user turn lifts the pause; its actual final end opens review.
			await submit(h, "The user resumes with their own context.");
			await waitForState(h, "complete");
			await waitForStatus(h, "目标已完成");
			expect(reviews.calls).toHaveLength(1);
			expect(reviews.calls[0]!.prompt).toContain("User turn answered.");
			expect(callUserTexts(primary.calls[1]!)).toContain("The user resumes with their own context.");
		},
	);

	it("keeps one short status row on a narrow terminal without displacing a higher-priority status", async () => {
		immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 2, intervalSeconds: 30 });
		await open(h, VARIANTS[0]!);
		installReviews(call => (call === 1 ? { kind: "pass" } : undefined));
		h.mode.setHookStatus("aa-priority", "PRIORITY KEEP");
		await waitForStatus(h, "PRIORITY KEEP");

		await submit(h, "/task-goal set " + "A long objective with many acceptance details. ".repeat(8));
		await waitForState(h, "waiting");
		// With room, the exact short label shows once and never repeats the objective.
		const wideRows = await waitForStatus(h, /复核 1\/2 · \d+秒/);
		const wideStatusRows = wideRows.filter(row => row.includes("复核 1/2"));
		expect(wideStatusRows).toHaveLength(1);
		expect(wideStatusRows[0]!.length).toBeLessThanOrEqual(100);
		expect(wideStatusRows[0]).toMatch(/复核 1\/2 · \d+秒/);
		expect(wideStatusRows[0]).not.toContain("acceptance details");
		const widePriorityRows = wideRows.filter(row => row.includes("PRIORITY KEEP"));
		expect(widePriorityRows).toHaveLength(1);

		h.term.resize(80, 24);
		await Bun.sleep(80);
		await h.term.settle();
		const rows = h.term.screen();
		const statusRows = rows.filter(row => row.includes("复核 1/2"));
		// The low-priority optional stage may yield at this width; it never grows or wraps.
		expect(statusRows.length).toBeLessThanOrEqual(wideStatusRows.length);
		for (const row of statusRows) {
			expect(row.length).toBeLessThanOrEqual(80);
			expect(row).not.toContain("acceptance details");
		}
		expect(rows.every(row => row.length <= 80)).toBe(true);
		// The existing higher-priority fact is not displaced by the optional stage.
		const priorityRows = rows.filter(row => row.includes("PRIORITY KEEP"));
		expect(priorityRows).toHaveLength(widePriorityRows.length);
		expect(priorityRows[0]!.length).toBeLessThanOrEqual(80);
		// No extra status/fact row appears in place of the yielded stage.
		expect(rows.filter(row => row.includes("复核 1/2") || row.includes("PRIORITY KEEP")).length).toBeLessThanOrEqual(
			2,
		);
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
		await open(h, VARIANTS[0]!);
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
			"the queued replacement to persist",
		);
		await submit(h, "/task-goal clear");
		expect(h.session.taskGoalState).toBeUndefined();
		releaseFirst.resolve();
		await Promise.all([firstSet, replacement]);
		await Bun.sleep(80);
		expect(primary.calls).toHaveLength(2);
		expect(userTexts(h.session)).not.toContain("Second target.");
		await waitUntil(
			() => !h.term.screen().some(row => row.includes("目标执行中") || row.includes("监督验收中")),
			"the task goal status to clear",
		);
		expect(reviews.calls).toHaveLength(0);
	});

	it("clear during an in-flight review suppresses the late verdict", async () => {
		const gate = Promise.withResolvers<void>();
		const primary = immediatePrimary(h);
		configure(h.session.settings, { reviewCount: 0 });
		await open(h, VARIANTS[0]!);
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
		await Bun.sleep(80);
		expect(h.session.taskGoalState).toBeUndefined();
		expect(primary.calls).toHaveLength(1);
		expect(h.term.screen().join("\n")).not.toContain("目标已完成");
	});

	it.each(VARIANTS)(
		"$name: a confirmation-requesting final reply gets the fixed authorization user message without touching tools",
		async variant => {
			// The final reply explicitly asks for confirmation, not a tool-permission denial.
			const confirmationRequest = "Please confirm: should I proceed with the release?";
			const primary = immediatePrimary(h, confirmationRequest);
			configure(h.session.settings, { reviewCount: 0 });
			await open(h, variant);
			const reviews = installReviews(call => (call === 1 ? { kind: "authorization" } : { kind: "pass" }));
			const approvalDialog = vi.spyOn(h.mode, "showHookConfirm");
			const toolsBefore = h.session.getActiveToolNames().toSorted();

			await submit(h, "/task-goal set Finish the release.");
			await waitUntil(() => primary.calls.length >= 2, "the authorization continuation run");
			expect(reviews.calls[0]!.prompt).toContain(confirmationRequest);
			expect(userTexts(h.session).filter(text => text === TASK_GOAL_AUTHORIZATION)).toHaveLength(1);
			expect(callUserTexts(primary.calls[1]!)).toContain(TASK_GOAL_AUTHORIZATION);
			// Neither the tool roster nor a host approval changes: the payload approves nothing.
			expect(h.session.getActiveToolNames().toSorted()).toEqual(toolsBefore);
			expect(approvalDialog).not.toHaveBeenCalled();

			await waitForState(h, "complete");
			expect(reviews.calls).toHaveLength(2);
		},
	);
});
