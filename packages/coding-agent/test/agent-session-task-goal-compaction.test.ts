import { afterEach, describe, expect, it, vi } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const h = useSessionHarness();

afterEach(() => {
	vi.restoreAllMocks();
});

const OBJECTIVE_MARKER = "Ship release TG-417.";
const OBJECTIVE = [OBJECTIVE_MARKER, "- Run the migration suite.", "- Report the migration suite result."].join("\n");
const MILESTONE = "Release milestone: the migration report is published.";
const RECEIPT = "Verification receipt: migration run 475 matched 23 rows.";
const WORK_CALL = { type: "toolCall", id: "work-1", name: "work", arguments: {} } as const;
const SETTINGS = {
	"compaction.enabled": true,
	"compaction.keepRecentTokens": 1,
	"compaction.thresholdPercent": -1,
	"compaction.methodOrder": ["soft"],
	"compaction.asyncEnabled": false,
	"contextPromotion.enabled": false,
	"todo.enabled": false,
	"retry.enabled": false,
} as const;

function textOf(message: object): string {
	if (!("content" in message)) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block?.type === "text" ? block.text : "")).join("");
}

// Stub the summary bytes, not preparation, committing the cut, or provider projection.
function stubSummary(summary: string) {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
}

function summaryInput(preparation: Parameters<typeof compactionModule.compact>[0]): string {
	return [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages].map(textOf).join("\n");
}

function expectCompactedRequest(context: Context, summary: string): void {
	const summaries = context.messages.filter(
		message => message.role === "user" && textOf(message).includes("<summary>"),
	);
	expect(summaries.map(textOf)).toEqual([expect.stringContaining(summary)]);
	const requestText = context.messages.map(textOf).join("\n");
	expect(requestText).not.toContain(OBJECTIVE_MARKER);
	expect(requestText).not.toContain("Current session goal (verbatim):");
}

describe("AgentSession task-goal delivery", () => {
	it.each(["clear", "replace"] as const)("can %s a dequeued goal before its request starts", async action => {
		const previous = "Already delivered goal";
		const recalled = "Withdraw this queued goal";
		const replacement = "Replacement goal";
		const companion = "Context for the recalled goal";
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const atGate = Promise.withResolvers<Context>();
		const releaseGate = Promise.withResolvers<void>();
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockResolvedValue(createAssistantMessage("No verdict."));
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const extensionRunner = await h.extensions(pi => {
			pi.on("before_agent_start", event => {
				if (!event.prompt.includes(recalled)) return;
				return {
					systemPrompt: [...event.systemPrompt, recalled],
					message: { customType: "recalled-goal-context", content: companion, display: false },
				};
			});
		}, sessionManager);
		const { session, agent, mock } = h.create({
			sessionManager,
			extensionRunner,
			mock: {
				responses: [
					async () => {
						firstRequest.resolve();
						await releaseFirst.promise;
						return { content: ["Initial goal response"] };
					},
					{ content: ["Replacement response"] },
				],
			},
		});
		agent.setSteeringMode("all");
		const removeGate = agent.addBeforeModelCall(async context => {
			if (!context.messages.some(message => textOf(message).includes(recalled))) return;
			atGate.resolve(context);
			await releaseGate.promise;
		});
		const running = session.setTaskGoal(previous);
		try {
			await firstRequest.promise;
			await session.setTaskGoal(recalled, "steer");
			const unrelated = "Keep the independent steer";
			if (action === "clear") await session.steer(unrelated);
			releaseFirst.resolve();
			const staleRequest = await atGate.promise;
			expect(staleRequest.systemPrompt).toContain(recalled);
			expect(staleRequest.messages.map(textOf).join("\n")).toContain(companion);
			expect(agent.peekSteeringQueue()).toEqual([]);
			expect(agent.peekDeliveringMessages("steering").map(textOf)).toContain(recalled);

			if (action === "clear") session.clearTaskGoal();
			else await session.setTaskGoal(replacement, "steer");
			releaseGate.resolve();
			await running;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			for (const call of mock.calls) {
				const sent = call.context.messages.map(textOf);
				expect(sent).toContain(previous);
				expect(sent).not.toContain(recalled);
				expect(sent).not.toContain(companion);
				expect(call.context.systemPrompt).not.toContain(recalled);
			}
			const transcript = session.messages.map(textOf);
			expect(transcript).toContain(previous);
			expect(transcript).not.toContain(recalled);
			expect(transcript).not.toContain(companion);
			if (action === "replace") {
				expect(mock.calls[1]?.context.messages.map(textOf)).toContain(replacement);
				expect(session.taskGoalState?.objective).toBe(replacement);
			} else {
				expect(mock.calls[1]?.context.messages.map(textOf)).toContain(unrelated);
				expect(session.taskGoalState).toBeUndefined();
			}
		} finally {
			releaseFirst.resolve();
			releaseGate.resolve();
			removeGate();
			session.clearTaskGoal();
		}
	});
});

describe("AgentSession task-goal compaction", () => {
	it("continues inline automatic compaction without sending the transient setup again", async () => {
		const summary = "Automatic summary of the release work.";
		const compact = stubSummary(summary);
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockResolvedValue(createAssistantMessage("No verdict."));
		const warmup = "Earlier release planning:\n" + "The rollback plan is already approved.\n".repeat(160);
		const { session, mock } = h.create({
			tools: [stubTool("work")],
			mock: {
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				responses: [
					{ content: ["Warm-up turn."], usage: { input: 1, output: 1 } },
					{ content: [WORK_CALL], usage: { input: 50_000, output: 100 } },
					{ content: [MILESTONE], usage: { input: 200, output: 50 } },
				],
			},
			settings: {
				...SETTINGS,
				"compaction.thresholdTokens": 8_000,
				"compaction.autoContinue": true,
				"compaction.midTurnEnabled": true,
			},
		});
		await session.prompt(warmup);
		await session.setTaskGoal(OBJECTIVE);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		expect(
			mock.calls[1]!.context.messages.some(message => message.role === "user" && textOf(message) === OBJECTIVE),
		).toBe(true);
		expect(compact).toHaveBeenCalledTimes(1);
		const source = summaryInput(compact.mock.calls[0]![0]);
		expect(source).toContain(warmup.trimEnd());
		expect(source).not.toContain(OBJECTIVE_MARKER);
		expectCompactedRequest(mock.calls[2]!.context, summary);
		expect(session.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toEqual([
			expect.objectContaining({ summary }),
		]);
		expect(session.taskGoalState?.objective).toBe(OBJECTIVE);
	});

	it("waits for a background handoff before reviewing the finished primary turn", async () => {
		const primaryStarted = Promise.withResolvers<void>();
		const primaryRelease = Promise.withResolvers<void>();
		const handoffStarted = Promise.withResolvers<void>();
		const handoffRelease = Promise.withResolvers<string>();
		const reviewed = Promise.withResolvers<void>();
		const review = vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (_m, _c, _o, trace) => {
			if (trace?.oneshotKind === "task_goal_review") reviewed.resolve();
			return createAssistantMessage('{"kind":"pass"}');
		});
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			handoffStarted.resolve();
			return handoffRelease.promise;
		});
		const { session } = h.create({
			mock: {
				responses: [
					{ content: ["Initial release notes."] },
					{ content: ["Migration suite planned."] },
					async () => {
						primaryStarted.resolve();
						await primaryRelease.promise;
						return { content: [MILESTONE] };
					},
				],
			},
			settings: {
				...SETTINGS,
				"compaction.thresholdTokens": 1_000_000,
				modelRoles: { smol: "anthropic/claude-opus-4-5" },
			},
		});
		await session.prompt("Release background.\n".repeat(100));
		await session.prompt("Prepare the migration suite.\n".repeat(100));
		const goal = session.setTaskGoal(OBJECTIVE);
		await primaryStarted.promise;
		const compact = session.compact(undefined, { mode: "handoff" });
		void compact.catch(handoffStarted.reject);
		try {
			await handoffStarted.promise;
			primaryRelease.resolve();
			await goal;
			await session.waitForIdle();
			expect(session.isBackgroundCompacting).toBe(true);
			expect(review.mock.calls.some(call => call[3]?.oneshotKind === "task_goal_review")).toBe(false);
		} finally {
			primaryRelease.resolve();
			handoffRelease.resolve("## Goal\nFinish the migration release.\n");
			await compact.catch(() => {});
		}
		await reviewed.promise;
	});

	it("reviews only the latest reply and in-memory goal after manual compaction", async () => {
		const summary = "Manual summary: migration work was performed.";
		const compact = stubSummary(summary);
		const finalReply = "The migration suite passed; all 23 rows matched.";
		const passVerdict = '{ "kind" : "pass" }';
		const reviews: Context[] = [];
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (_model, context, _options, trace) => {
			if (trace?.oneshotKind !== "task_goal_review") return createAssistantMessage("No verdict.");
			reviews.push(context);
			return createAssistantMessage(reviews.length === 1 ? '{"kind":"pending"}' : passVerdict);
		});
		const { session, mock } = h.create({
			tools: [stubTool("work", async () => ({ content: [{ type: "text", text: RECEIPT }] }))],
			mock: { responses: [{ content: [WORK_CALL] }, { content: [MILESTONE] }, { content: [finalReply] }] },
			settings: {
				...SETTINGS,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.autoContinue": false,
				modelRoles: { smol: "anthropic/claude-opus-4-5" },
			},
		});
		const firstReviewSettled = Promise.withResolvers<void>();
		const completionSettled = Promise.withResolvers<void>();
		session.enableTaskGoal(() => {
			const phase = session.taskGoalState?.phase;
			if (phase === "pending") firstReviewSettled.resolve();
			if (phase === "complete") completionSettled.resolve();
		});
		await session.setTaskGoal(OBJECTIVE);
		await session.waitForIdle();
		await firstReviewSettled.promise;
		expect(reviews).toHaveLength(1);
		expect(
			session.sessionManager
				.getBranch()
				.some(entry => entry.type === "message" && textOf(entry.message) === OBJECTIVE),
		).toBe(false);
		expect(await session.compact()).toMatchObject({ summary });
		expect(mock.calls).toHaveLength(2); // Manual compaction does not start a new main-agent turn.

		const source = summaryInput(compact.mock.calls[0]![0]);
		expect(source).toContain(RECEIPT);
		expect(source).not.toContain(OBJECTIVE_MARKER);
		const followUp = "Double-check the release status.";
		await session.prompt(followUp);
		const next = mock.calls[2]!.context;
		expectCompactedRequest(next, summary);
		expect(next.messages.filter(message => textOf(message) === MILESTONE)).toEqual([
			expect.objectContaining({ role: "assistant" }),
		]);
		expect(next.messages.map(textOf).join("\n")).not.toContain(RECEIPT);

		await completionSettled.promise;
		expect(reviews).toHaveLength(2);
		const reviewedText = reviews.slice(1).map(({ systemPrompt, messages }) => {
			expect(messages.map(message => message.role)).toEqual(["user"]);
			return [systemPrompt, ...messages.map(textOf)].join("\n");
		});
		for (const body of reviewedText) {
			expect(body).toContain(OBJECTIVE);
			expect(body).toContain(finalReply);
			for (const excluded of [MILESTONE, RECEIPT, summary, followUp, passVerdict]) {
				expect(body).not.toContain(excluded);
			}
		}
	});
});
