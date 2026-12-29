import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { goalFromModeData } from "@oh-my-pi/pi-coding-agent/goals/state";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { stubTool } from "./helpers/agent-session-9";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { pressKey } from "./helpers/mode-terminal";
import { type ModeHarness, useModeHarness } from "./helpers/tcodingagen19";
import { IMAGE_ONE } from "./helpers/tcodingagen23";

const ACTIVE = "Keep the release train running.";
const EMPTY = "Goal queue is empty.";

/** Wait for the real Enter callback (which runs even without a main-loop input waiter). */
function pressSubmit({ mode }: ModeHarness): Promise<void> {
	const submit = mode.composer.onSubmit;
	if (!submit) throw new Error("Composer has no submit handler");
	const finished = Promise.withResolvers<void>();
	mode.composer.onSubmit = (...args) => {
		mode.composer.onSubmit = submit;
		finished.resolve(Promise.resolve(submit(...args)));
	};
	pressKey(mode.shell, "enter");
	return finished.promise;
}

function submit(h: ModeHarness, text: string): Promise<void> {
	h.mode.composer.setText(text);
	return pressSubmit(h);
}

function waitForRows(h: ModeHarness, ...parts: (string | RegExp)[]): Promise<void> {
	return h.term.waitFor(rows => {
		const text = rows.join("\n");
		return parts.every(part => (typeof part === "string" ? text.includes(part) : part.test(text)));
	});
}

function requestText(context: Context): string {
	return JSON.stringify([context.systemPrompt, context.messages]);
}

async function sessionLog({ session: { sessionManager } }: ModeHarness): Promise<string> {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a file-backed session");
	return Bun.file(file).text();
}

/** Journaled goal-mode entries for `objective`: a queue objective appears only after delivery. */
function journalGoalEntries({ session: { sessionManager } }: ModeHarness, objective: string) {
	return sessionManager
		.getEntries()
		.filter(
			entry =>
				entry.type === "mode_change" &&
				entry.mode === "goal" &&
				(entry.data?.goal as { objective?: string } | undefined)?.objective === objective,
		);
}

async function waitForGoalJournal(h: ModeHarness, objective: string): Promise<void> {
	for (let i = 0; i < 300 && journalGoalEntries(h, objective).length === 0; i++) await Bun.sleep(10);
}

/** Reopen the session file as a restart would, without disturbing the live mode. */
async function reopenContext(h: ModeHarness) {
	await h.session.sessionManager.flush();
	const file = h.session.sessionFile;
	if (!file) throw new Error("Expected a materialized session file");
	return (await SessionManager.open(file)).buildSessionContext();
}

/** Resolve the pending main-loop input wait so it does not outlive the test. */
async function releaseInputWaiter(h: ModeHarness, waiter: Promise<unknown>): Promise<void> {
	h.mode.onInputCallback?.({ text: "", cancelled: true, started: false });
	await waiter;
}

describe("InteractiveMode /goal-queue command", () => {
	let runTool: OmitThisParameter<agentCore.AgentTool["execute"]>;
	const h = useModeHarness({
		terminal: { columns: 120, rows: 36 },
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		session: () => ({
			settings: Settings.isolated({
				modelRoles: { smol: "anthropic/claude-sonnet-4-5" },
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.methodOrder": ["soft"],
				"retry.enabled": false,
			}),
			toolRegistry: new Map([["read", stubTool("read", (...args) => runTool(...args))]]),
			builtInToolNames: ["read"],
			createVibeTools: () => VIBE_TOOL_NAMES.map(name => stubTool(name)),
		}),
	});

	let reviews: string[];
	beforeEach(async () => {
		runTool = async () => ({ content: [{ type: "text", text: "Read complete." }] });
		reviews = [];
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (_model, context, _options, trace) => {
			if (trace?.oneshotKind === "task_goal_review") reviews.push(requestText(context));
			return createAssistantMessage("No verdict.");
		});
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	it("keeps ordered multiline and duplicate objectives local and clears only waiting goals", async () => {
		const mock = createMockModel({ responses: [{ content: ["The release still needs work."] }] });
		h.session.agent.streamFn = mock.stream;
		await submit(h, "/goal-queue Cannot run without a current objective");
		await waitForRows(h, /start.*goal|no.*goal|requires.*goal/i);
		await submit(h, "/goal-queue");
		await waitForRows(h, EMPTY);
		expect(mock.calls).toHaveLength(0);

		await submit(h, "/team");
		await submit(h, `/task-goal set ${ACTIVE}`);
		const park = "clear stale caches\n  Acceptance: old builds must remain reproducible.";
		await submit(h, `/goal-queue\n${park}`);
		await submit(h, "/goal-queue retry the staging migration");
		await submit(h, `/goal-queue ${park}`);
		await submit(h, "/goal-queue");
		await waitForRows(
			h,
			/1[.)]\s+clear stale caches[\s\S]*Acceptance: old builds must remain reproducible\./,
			/2[.)]\s+retry the staging migration[\s\S]*3[.)]\s+clear stale caches[\s\S]*Acceptance: old builds must remain reproducible\./,
		);

		h.mode.composer.setRichText(["/goal-queue Objective with image ", { type: "image", n: 1 }], [IMAGE_ONE]);
		await pressSubmit(h);
		await waitForRows(h, /goal.queue.*text only/i);
		expect(h.mode.composer.pendingImages).toEqual([IMAGE_ONE]);
		h.mode.composer.setRichText([], []);

		const recording = { type: "audio" as const, data: "c2FtcGxl", mimeType: "audio/wav" };
		h.mode.composer.setText("/goal-queue Inspect this recording ");
		h.mode.composer.attachAudio(recording, { link: "local://recording.wav" });
		const draft = h.mode.composer.richText();
		await pressSubmit(h);
		await waitForRows(h, /goal.queue.*remove the attachments/i);
		expect(h.mode.composer.richText()).toEqual(draft);
		expect(h.mode.composer.pendingAudios).toEqual([recording]);
		expect(h.mode.composer.pendingAudioLinks).toEqual(["local://recording.wav"]);
		h.mode.composer.setRichText([], []);

		await submit(h, "/goal-queue");
		const lastQueued = /3[.)]\s+clear stale caches/;
		await waitForRows(h, lastQueued);
		expect(h.term.screen().join("\n")).not.toMatch(/4[.)]\s+(Objective with image|Inspect this recording)/);
		await submit(h, "/goal-queue  clear  ");
		await submit(h, "/goal-queue");
		await h.term.waitFor(
			rows => rows.findLastIndex(row => row.includes(EMPTY)) > rows.findLastIndex(row => lastQueued.test(row)),
		);
		expect(h.session.taskGoalState?.objective).toBe(ACTIVE);
		expect(mock.calls).toHaveLength(1);
		const remoteCommands = await buildAvailableSlashCommands(
			h.session,
			{ plan: true, loop: true, goal: true },
			async () => [],
		);
		expect(remoteCommands.some(command => command.name === "goal-queue")).toBe(false);
	}, 10_000);

	it("does not run a recalled literal goal-queue command or let takeover clear the queue", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["The release still needs work."] };
				},
				{ content: ["Acknowledged."] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await submit(h, "/team");
		const active = submit(h, `/task-goal set ${ACTIVE}`);
		const literal = "/goal-queue clear";
		const waiting = "Verify the rollout plan.";
		try {
			await started.promise;
			await submit(h, `/goal-queue ${waiting}`);
			h.mode.yellowChat = { on: true, command() {} };
			await submit(h, literal);
			expect(h.mode.composer.text()).toBe(literal);
			pressKey(h.mode.shell, "ctrl+q");
			expect(h.mode.composer.text()).toBe(literal);
			h.mode.yellowChat = undefined;
			await submit(h, `/queue ${literal}`);
			pressKey(h.mode.shell, "alt+up");
			await pressSubmit(h);
			// The same literal must survive the bulk handback that Escape uses.
			new InputController(h.mode).restoreQueuedMessagesToEditor();
			await pressSubmit(h);
			await submit(h, "/goal-queue");
			await waitForRows(h, /1[.)]\s+Verify the rollout plan\./);
		} finally {
			finish.resolve();
			await active;
		}
		await h.session.waitForIdle();
		expect(requestText(mock.calls.at(-1)!.context)).toContain(literal);
	}, 10_000);

	it("does not send waiting objectives to the main model, tools, compaction, review, or history", async () => {
		const inStream = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		const inTool = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const inCompaction = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		const summary = "Earlier release discussion was recorded.";
		// The body of an explicit /queue command remains a message when compaction replays it.
		const ordinary = "/goal-queue Report regular follow-up MQ-187.";
		const streamingObjective = "Future streaming objective MQ-181.";
		const toolObjective = "Future tool objective MQ-182.";
		const compactObjective = "Future compaction objective MQ-183.";
		const compactionSources: string[] = [];
		runTool = async () => {
			inTool.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "Read complete." }] };
		};
		vi.spyOn(compaction, "compact").mockImplementation(async preparation => {
			compactionSources.push(JSON.stringify([preparation.messagesToSummarize, preparation.turnPrefixMessages]));
			inCompaction.resolve();
			await releaseCompaction.promise;
			return {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
		const mock = createMockModel({
			responses: [
				{ content: ["Earlier reply."] },
				async () => {
					inStream.resolve();
					await releaseStream.promise;
					return { content: [{ type: "toolCall", name: "read", arguments: {} }] };
				},
				{ content: ["The release is still in progress."] },
				{ content: ["Regular follow-up acknowledged."] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await h.session.prompt("Earlier release discussion:\n" + "The rollback plan was reviewed.\n".repeat(160));
		await submit(h, "/team");
		const setting = submit(h, `/task-goal set ${ACTIVE}`);
		let compacting: Promise<void> | undefined;
		try {
			await inStream.promise;
			await submit(h, `/goal-queue ${streamingObjective}`);
			releaseStream.resolve();
			await inTool.promise;
			await submit(h, `/goal-queue ${toolObjective}`);
			releaseTool.resolve();
			await setting;
			await h.session.waitForIdle();

			compacting = submit(h, "/compact soft");
			await inCompaction.promise;
			h.mode.composer.setText(`/goal-queue ${compactObjective}`);
			pressKey(h.mode.shell, "ctrl+q");
			await waitForRows(h, "Queued goal #3.");
			await submit(h, `/queue ${ordinary}`);
			releaseCompaction.resolve();
			await compacting;
			await h.session.waitForIdle();
		} finally {
			releaseStream.resolve();
			releaseTool.resolve();
			releaseCompaction.resolve();
			await Promise.all([setting, compacting]);
		}

		await submit(h, "/goal-queue");
		await waitForRows(h, streamingObjective, toolObjective, compactObjective);
		const lastRequest = requestText(mock.calls.at(-1)!.context);
		expect(lastRequest).toContain(ordinary);
		await h.term.waitFor(() => reviews.some(review => review.includes("Regular follow-up acknowledged.")));
		expect(reviews.every(review => review.includes(ACTIVE))).toBe(true);
		const log = await sessionLog(h);
		expect(log).toContain(summary);
		expect(log).toContain(ordinary);
		const history = h.mode.historyStorage;
		if (!history) throw new Error("Expected prompt history to be available");
		await history.flush();
		const prompts = history.getRecent(100, { sessionId: h.session.sessionId }).map(entry => entry.prompt);
		expect(prompts).toContain(`/queue ${ordinary}`);
		const destinations = [
			log,
			...prompts,
			...compactionSources,
			...reviews,
			...mock.calls.map(call => requestText(call.context)),
		];
		for (const objective of [streamingObjective, toolObjective, compactObjective]) {
			expect(destinations.some(text => text.includes(objective))).toBe(false);
		}
	}, 10_000);

	it("journals a queued goal only after delivery, so a restart restores the delivered goal", async () => {
		const next = "Publish the queued release notes.";
		const queuedTurn = Promise.withResolvers<void>();
		const releaseQueuedTurn = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					queuedTurn.resolve();
					await releaseQueuedTurn.promise;
					return { content: ["Queued goal acknowledged."] };
				},
				{ content: ["Continuing the queued goal."] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await submit(h, `/goal set ${ACTIVE}`);
		await submit(h, `/goal-queue ${next}`);
		// The goal tool is not part of this harness's tool registry; complete through its runtime.
		await h.session.goalRuntime.completeGoalFromTool();
		// Returning to the main loop's input wait exits the completed goal and hands the queue the turn.
		const waiter = h.mode.getUserInput();
		try {
			await queuedTurn.promise;
			// The queued goal's turn is still blocked, so only its delivery can have journaled it.
			await waitForGoalJournal(h, next);
			expect(journalGoalEntries(h, next).length).toBeGreaterThan(0);
		} finally {
			releaseQueuedTurn.resolve();
			await releaseInputWaiter(h, waiter);
		}

		await h.session.waitForIdle();
		const context = await reopenContext(h);
		expect(context.mode).toBe("goal");
		expect(goalFromModeData(context.modeData)?.objective).toBe(next);
	}, 15_000);

	it("keeps an undelivered goal at the head only in memory", async () => {
		const next = "An objective whose delivery never starts.";
		const last = "A later objective that must keep waiting.";
		h.session.agent.streamFn = createMockModel({
			responses: [{ content: ["Idle after the failed handoff."] }],
		}).stream;
		await submit(h, `/goal set ${ACTIVE}`);
		await submit(h, `/goal-queue ${next}`);
		await submit(h, `/goal-queue ${last}`);
		const dropped = vi.spyOn(h.session, "startQueuedGoal").mockRejectedValue(new PromptDroppedError());
		// The goal tool is not part of this harness's tool registry; complete through its runtime.
		await h.session.goalRuntime.completeGoalFromTool();
		// Returning to the main loop's input wait exits the completed goal and attempts the handoff.
		const waiter = h.mode.getUserInput();
		try {
			await waitForRows(h, /Goal start failed/);
			await submit(h, "/goal-queue");
			await waitForRows(
				h,
				/1[.)]\s+An objective whose delivery never starts\./,
				/2[.)]\s+A later objective that must keep waiting\./,
			);
			expect(dropped).toHaveBeenCalledTimes(1);
		} finally {
			dropped.mockRestore();
			await releaseInputWaiter(h, waiter);
		}

		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(journalGoalEntries(h, next)).toHaveLength(0);
		expect(journalGoalEntries(h, last)).toHaveLength(0);
		const context = await reopenContext(h);
		expect(context.mode).toBe("none");
		expect(goalFromModeData(context.modeData)).toBeUndefined();
	}, 15_000);
});
