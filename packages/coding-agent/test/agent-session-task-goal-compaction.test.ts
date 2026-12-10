import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskGoalReview from "@oh-my-pi/pi-coding-agent/session/task-goal-review";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

afterEach(() => {
	vi.restoreAllMocks();
});

const GOAL_A = [
	"Ship the release in two phases.",
	"- Run the full migration suite.",
	"- Record every acceptance failure verbatim.",
	"- TASK-GOAL-NEEDLE-AUTO-UNIQUE",
].join("\n");
const GOAL_B = GOAL_A.replace("two phases", "three phases").replace(
	"TASK-GOAL-NEEDLE-AUTO-UNIQUE",
	"TASK-GOAL-NEEDLE-REPLACED-UNIQUE",
);
const NEEDLE_A = "TASK-GOAL-NEEDLE-AUTO-UNIQUE";
const NEEDLE_B = "TASK-GOAL-NEEDLE-REPLACED-UNIQUE";
const SLOT_OPEN = "Current session goal (verbatim):";

/** Large, distinct prior user history that is eligible to be discarded by a 1-token keep budget. */
function warmupHistory(count = 160): string {
	return Array.from(
		{ length: count },
		(_, index) =>
			`warmup-row-${index}: {"kind":"discardable","index":${index},"marker":"discardable-history-${index}"}`,
	).join("\n");
}

function textOf(message: object): string {
	if ("summary" in message && typeof message.summary === "string") return message.summary;
	if (!("content" in message)) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap(part =>
			part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
				? [String(part.text)]
				: [],
		)
		.join("");
}

type ObservedMessage = { role: string; content?: unknown; summary?: unknown };

function requestOf(call: { context: { messages: readonly unknown[] } }): ObservedMessage[] {
	return call.context.messages as unknown as ObservedMessage[];
}

/** The hidden slot is appended last, after every retained message. */
function goalSlots(messages: readonly ObservedMessage[]): ObservedMessage[] {
	return messages.filter(message => textOf(message).startsWith(SLOT_OPEN));
}

function expectSingleGoalSlot(messages: readonly ObservedMessage[], objective: string): void {
	const slots = goalSlots(messages);
	expect(slots).toHaveLength(1);
	expect(messages.at(-1)).toBe(slots[0]);
	expect(slots[0]?.role).toBe("developer");
	const body = textOf(slots[0]!);
	expect(body.startsWith(SLOT_OPEN)).toBe(true);
	expect(body).toContain(objective);
}

/** Provider-ready summary: a `user` message wrapping the concrete summary bytes. */
function expectProviderSummary(messages: readonly ObservedMessage[], summary: string): void {
	const summaries = messages.filter(message => message.role === "user" && textOf(message).includes("<summary>"));
	expect(summaries).toHaveLength(1);
	const body = textOf(summaries[0]!);
	expect(body).toContain(NEEDLE_A);
	expect(body).toContain(summary);
}

/** The compaction restore is call-local: no chat row and no persisted custom entry. */
function expectNoGoalContextRow(session: AgentSession, sessionManager: SessionManager): void {
	expect(session.messages.some(message => textOf(message).startsWith(SLOT_OPEN))).toBe(false);
	expect(
		sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "task-goal-context"),
	).toHaveLength(0);
}

function muteReview(): void {
	vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
}

function compactionResult(summary: string) {
	return async (preparation: Parameters<typeof compactionModule.compact>[0]) => ({
		summary,
		shortSummary: undefined,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	});
}

function mockCompaction(summary: string) {
	return vi.spyOn(compactionModule, "compact").mockImplementation(compactionResult(summary));
}

function watchUserRows(session: AgentSession): string[] {
	const rows: string[] = [];
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "user") rows.push(textOf(event.message));
	});
	return rows;
}

type AutoCompactionEvent =
	| { kind: "start"; reason: string; action: string }
	| { kind: "end"; action: string; skipped?: boolean; errorMessage?: string; committed: boolean };

function watchAutoCompaction(session: AgentSession): AutoCompactionEvent[] {
	const events: AutoCompactionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_start") {
			events.push({ kind: "start", reason: event.reason, action: event.action });
		} else if (event.type === "auto_compaction_end") {
			events.push({
				kind: "end",
				action: event.action,
				skipped: event.skipped,
				errorMessage: event.errorMessage,
				committed: event.result !== undefined,
			});
		}
	});
	return events;
}

async function waitForCalls(mock: { calls: readonly unknown[] }, count: number, what: string): Promise<void> {
	const start = Date.now();
	while (mock.calls.length < count) {
		if (Date.now() - start > 3_000) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(1);
	}
}

const AUTO_SETTINGS = {
	"compaction.enabled": true,
	"compaction.keepRecentTokens": 1,
	"compaction.thresholdTokens": 8000,
	"compaction.thresholdPercent": -1,
	"compaction.methodOrder": ["soft"],
	"compaction.autoContinue": true,
	"compaction.midTurnEnabled": true,
	"compaction.asyncEnabled": false,
	"contextPromotion.enabled": false,
	"todo.enabled": false,
	"retry.enabled": false,
} as const;

describe("AgentSession task-goal compaction context", () => {
	it("adds exactly one full goal slot to the inline auto-continuation request, even when the summary repeats the goal", async () => {
		muteReview();
		const summary = `Automatic summary.\nObjective under review:\n${GOAL_A}`;
		const compactionSpy = mockCompaction(summary);
		const tool = stubTool("work");
		let calls = 0;
		const { session, mock } = h.create({
			tools: [tool],
			mock: {
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				handler: () => {
					if (++calls === 1) return { content: ["Warm-up turn."], usage: { input: 1, output: 1 } };
					if (calls === 2) {
						return {
							content: [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }],
							usage: { input: 50_000, output: 100 },
						};
					}
					return { content: ["All work is done."], usage: { input: 200, output: 50 } };
				},
			},
			settings: { ...AUTO_SETTINGS },
		});
		const userRows = watchUserRows(session);
		const autoCompaction = watchAutoCompaction(session);
		// A real discardable turn: keepRecentTokens:1 must leave a cut to summarize.
		await session.prompt(warmupHistory());
		session.enableTaskGoal();

		await session.setTaskGoal(GOAL_A);
		await waitForCalls(mock, 3, "the inline compaction continuation");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		const next = requestOf(mock.calls[2]!);
		expect({ compactionCalls: compactionSpy.mock.calls.length, autoCompaction }).toMatchObject({
			compactionCalls: 1,
			autoCompaction: expect.arrayContaining([expect.objectContaining({ kind: "end", committed: true })]),
		});
		const committed = session.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(committed).toHaveLength(1);
		expect(committed[0]).toMatchObject({ summary });
		// Show the provider-bound text when no summary reached the request.
		const requestText = next.map(message => textOf(message)).join("\n");
		expect(requestText).toContain("<summary>");
		expect(requestText).toContain(summary);
		expectProviderSummary(next, summary);
		expectSingleGoalSlot(next, GOAL_A);
		expectNoGoalContextRow(session, session.sessionManager);
		expect(userRows.filter(text => text === GOAL_A)).toHaveLength(1);

		// Same session/goal: a manual pass after the inline auto pass must replace the slot, not accumulate it.
		const manualSummary = `Consecutive manual summary.\nObjective:\n${GOAL_A}`;
		compactionSpy.mockImplementation(compactionResult(manualSummary));
		await session.compact();
		await session.prompt("First request after the consecutive manual compaction.");
		const afterManual = requestOf(mock.calls.at(-1)!);
		const committedAfterManual = session.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(committedAfterManual).toHaveLength(2);
		expect(committedAfterManual[1]).toMatchObject({ summary: manualSummary });
		const manualRequestText = afterManual.map(message => textOf(message)).join("\n");
		expect(manualRequestText).toContain(manualSummary);
		expectProviderSummary(afterManual, manualSummary);
		expectSingleGoalSlot(afterManual, GOAL_A);
		expectNoGoalContextRow(session, session.sessionManager);
		expect(userRows.filter(text => text === GOAL_A)).toHaveLength(1);
	});

	it("adds the slot to the first request after a post-loop automatic continuation", async () => {
		muteReview();
		const summary = `Post-loop summary.\nGoal:\n${GOAL_A}`;
		const compactionSpy = mockCompaction(summary);
		let calls = 0;
		const { session, mock } = h.create({
			mock: {
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				handler: () => {
					if (++calls === 1) return { content: ["Warm-up turn."], usage: { input: 1, output: 1 } };
					if (calls === 2) {
						return { content: ["The first turn is finished."], usage: { input: 50_000, output: 100 } };
					}
					return { content: ["The queued follow-up is handled."], usage: { input: 200, output: 50 } };
				},
			},
			settings: { ...AUTO_SETTINGS },
		});
		const userRows = watchUserRows(session);
		const autoCompaction = watchAutoCompaction(session);
		let queued = false;
		session.subscribe(event => {
			if (event.type !== "auto_compaction_start" || queued || !session.taskGoalState) return;
			queued = true;
			// The loop has already ended: this queued input is why the session must continue afterwards.
			session.agent.followUp({
				role: "user",
				content: "QUEUED-AFTER-LOOP",
				timestamp: Date.now(),
			});
		});
		// A real discardable turn so the post-loop pass has something to summarize.
		await session.prompt(warmupHistory());
		session.enableTaskGoal();

		await session.setTaskGoal(GOAL_A);
		await waitForCalls(mock, 3, "the post-loop continuation");
		await session.waitForIdle();

		expect(queued).toBe(true);
		expect(mock.calls.length).toBeGreaterThanOrEqual(3);
		const next = requestOf(mock.calls[2]!);
		expect({ compactionCalls: compactionSpy.mock.calls.length, autoCompaction }).toMatchObject({
			compactionCalls: 1,
			autoCompaction: expect.arrayContaining([expect.objectContaining({ kind: "end", committed: true })]),
		});
		const committed = session.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(committed).toHaveLength(1);
		expect(committed[0]).toMatchObject({ summary });
		// Show the provider-bound text when no summary reached the request.
		const requestText = next.map(message => textOf(message)).join("\n");
		expect(requestText).toContain("<summary>");
		expect(requestText).toContain(summary);
		expect(next.some(message => message.role === "user" && textOf(message) === "QUEUED-AFTER-LOOP")).toBe(true);
		expectProviderSummary(next, summary);
		expectSingleGoalSlot(next, GOAL_A);
		expectNoGoalContextRow(session, session.sessionManager);
		expect(userRows.filter(text => text === GOAL_A)).toHaveLength(1);
	});

	it("adds the slot to the first request after a manual compaction", async () => {
		muteReview();
		const summary = `Manual summary.\nObjective:\n${GOAL_A}`;
		mockCompaction(summary);
		const { session, mock } = h.create({
			mock: { handler: () => ({ content: ["Done."], usage: { input: 200, output: 50 } }) },
			settings: {
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			},
		});
		const userRows = watchUserRows(session);
		session.enableTaskGoal();
		await session.setTaskGoal(GOAL_A);
		await session.prompt("Second turn before manual compaction.");
		expect(goalSlots(requestOf(mock.calls[1]!))).toHaveLength(0);

		await session.compact();
		await session.prompt("First request after manual compaction.");

		const next = requestOf(mock.calls[2]!);
		expectProviderSummary(next, summary);
		expectSingleGoalSlot(next, GOAL_A);
		expectNoGoalContextRow(session, session.sessionManager);
		expect(userRows.filter(text => text === GOAL_A)).toHaveLength(1);
	});

	it("does not restore a cleared goal into the request after manual compaction", async () => {
		muteReview();
		mockCompaction(`Manual summary.\nObjective:\n${GOAL_A}`);
		const { session, mock } = h.create({
			mock: { handler: () => ({ content: ["Done."], usage: { input: 200, output: 50 } }) },
			settings: {
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			},
		});
		const userRows = watchUserRows(session);
		session.enableTaskGoal();
		await session.setTaskGoal(GOAL_A);
		await session.prompt("Second turn before manual compaction.");
		await session.compact();

		session.clearTaskGoal();
		await session.prompt("First request after clearing the goal.");

		const next = requestOf(mock.calls.at(-1)!);
		expect(goalSlots(next)).toHaveLength(0);
		expect(session.taskGoalState).toBeUndefined();
		expectNoGoalContextRow(session, session.sessionManager);
		// The original set row stays in history; clearing never rewrites the transcript.
		expect(userRows.filter(text => text === GOAL_A)).toHaveLength(1);
	});

	it("uses the replacement objective, not the old one, in the request after manual compaction", async () => {
		muteReview();
		mockCompaction(`Manual summary.\nObjective:\n${GOAL_A}`);
		const { session, mock } = h.create({
			mock: { handler: () => ({ content: ["Done."], usage: { input: 200, output: 50 } }) },
			settings: {
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.autoContinue": false,
				"retry.enabled": false,
			},
		});
		session.enableTaskGoal();
		await session.setTaskGoal(GOAL_A);
		await session.prompt("Second turn before manual compaction.");
		await session.compact();

		await session.setTaskGoal(GOAL_B);

		const next = requestOf(mock.calls.at(-1)!);
		expectSingleGoalSlot(next, GOAL_B);
		const slot = textOf(goalSlots(next)[0]!);
		expect(slot).toContain(NEEDLE_B);
		expect(slot).not.toContain(NEEDLE_A);
		expect(session.taskGoalState?.objective).toBe(GOAL_B);
		expectNoGoalContextRow(session, session.sessionManager);
	});
});
