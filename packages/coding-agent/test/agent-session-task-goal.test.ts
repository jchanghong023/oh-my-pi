import { afterEach, describe, expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	TASK_GOAL_AUTHORIZATION,
	type TaskGoalState,
	type TaskGoalVerdict,
} from "@oh-my-pi/pi-coding-agent/session/task-goal";
import * as taskGoalReview from "@oh-my-pi/pi-coding-agent/session/task-goal-review";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

afterEach(() => {
	vi.restoreAllMocks();
});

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

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.filter(message => message.role === "user").map(message => textOf(message));
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(1);
	}
}

/** Spy the supervisor's injected acceptance call; the options/branch arguments stay real. */
function spyReview(handler: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>) {
	return vi
		.spyOn(taskGoalReview, "reviewTaskGoal")
		.mockImplementation(((...args: Parameters<typeof taskGoalReview.reviewTaskGoal>) =>
			handler(args[2], args[3])) as typeof taskGoalReview.reviewTaskGoal);
}

describe("AgentSession task-goal lifecycle", () => {
	it("materializes the current session with the goal on disk before the first model reply", async () => {
		vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const firstReply = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
		const { session } = h.create({
			sessionManager,
			mock: {
				handler: async () => {
					firstReply.resolve();
					await releaseReply.promise;
					return { content: ["Done."] };
				},
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();
		const objective = "Persist the goal before the first reply.\n- Acceptance: the disk record exists.";
		const run = session.setTaskGoal(objective);
		try {
			await firstReply.promise;
			expect(sessionManager.isSessionOnDisk()).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a materialized session file");
			const entries = readFileSync(file, "utf8")
				.split(/\r?\n/)
				.filter(Boolean)
				.map(
					line =>
						JSON.parse(line) as {
							type?: string;
							customType?: string;
							data?: { kind?: string; objective?: string };
						},
				);
			expect(
				entries.some(
					entry =>
						entry.type === "custom" &&
						entry.customType === "task-goal" &&
						entry.data?.kind === "set" &&
						entry.data.objective === objective,
				),
			).toBe(true);
		} finally {
			releaseReply.resolve();
			await run;
		}
		await session.waitForIdle();
	});

	it("starts one acceptance only after the final idle, not during a gated tool or a session_stop continuation", async () => {
		let reviews = 0;
		const reviewStarted = Promise.withResolvers<void>();
		const idleAtReview: boolean[] = [];
		const sessionRef: { current?: AgentSession } = {};
		spyReview(async () => {
			reviews++;
			const current = sessionRef.current;
			idleAtReview.push(current?.isRunActive === false && current.isStreaming === false);
			reviewStarted.resolve();
			return undefined;
		});

		const toolEntered = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const gated = stubTool("gated", async () => {
			toolEntered.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "tool released" }] };
		});
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const agentEnds: Array<{ willContinue?: boolean; reviews: number }> = [];
		let sessionStops = 0;
		const extensionRunner = await h.extensions(pi => {
			pi.on("agent_end", event => {
				agentEnds.push({ willContinue: event.willContinue, reviews });
			});
			pi.on("session_stop", async () =>
				++sessionStops === 1 ? { continue: true, additionalContext: "keep going" } : undefined,
			);
		}, sessionManager);
		const { session } = h.create({
			sessionManager,
			extensionRunner,
			tools: [gated],
			mock: {
				responses: [
					{ content: [{ type: "toolCall", id: "gated-1", name: "gated", arguments: {} }] },
					{ content: ["first settle"] },
					{ content: ["after continuation"] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		sessionRef.current = session;
		session.enableTaskGoal();

		const run = session.setTaskGoal("Ship the release.\nAcceptance: the release tests pass.");
		await toolEntered.promise;
		await Bun.sleep(10);
		expect(reviews).toBe(0);

		releaseTool.resolve();
		await run;
		await reviewStarted.promise;

		expect(reviews).toBe(1);
		expect(idleAtReview).toEqual([true]);
		expect(agentEnds).toHaveLength(2);
		expect(agentEnds[0]?.willContinue).toBe(true);
		expect(agentEnds[0]?.reviews).toBe(0);
	});

	it.each([
		["pass", { kind: "pass" } as TaskGoalVerdict],
		["continue", { kind: "continue", message: "STALE-CONTINUE-DELIVERY" } as TaskGoalVerdict],
	])(
		"discards a held %s from the previous round and re-evaluates once the new idle is current",
		async (_kind, stale) => {
			const held = Promise.withResolvers<TaskGoalVerdict | undefined>();
			let reviews = 0;
			let firstSignal: AbortSignal | undefined;
			spyReview(async (_state, signal) => {
				reviews++;
				if (reviews === 1) {
					firstSignal = signal;
					return held.promise;
				}
				return undefined;
			});

			const requests: string[][] = [];
			const { session, mock } = h.create({
				mock: {
					handler: context => {
						requests.push(context.messages.map(message => JSON.stringify(message)));
						return { content: ["Done."] };
					},
				},
				settings: { "compaction.enabled": false, "retry.enabled": false },
			});
			session.enableTaskGoal();

			await session.setTaskGoal("Finish the first objective.");
			await waitFor("the first acceptance request", () => reviews === 1);

			await session.prompt("Start a second round.");
			expect(firstSignal?.aborted).toBe(true);
			// The stale request still holds the only supervisor slot: no second request yet.
			expect(reviews).toBe(1);

			held.resolve(stale);
			await waitFor("the new round's acceptance", () => reviews === 2);
			await Bun.sleep(10);

			// A stale pass must not enter the review sequence, and a stale continuation must not start a turn.
			expect(mock.calls).toHaveLength(2);
			expect(session.taskGoalState?.phase).not.toBe("complete");
			expect(session.taskGoalState?.phase).not.toBe("waiting");
			expect(session.taskGoalState?.review?.passed ?? 0).toBe(0);
			expect(userTexts(session.messages)).not.toContain("STALE-CONTINUE-DELIVERY");
			expect(requests[1]?.join("\n")).not.toContain("STALE-CONTINUE-DELIVERY");
		},
	);

	it("clear while a verdict is held removes the goal and never applies the old pass", async () => {
		const held = Promise.withResolvers<TaskGoalVerdict | undefined>();
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			if (reviews === 1) return held.promise;
			return undefined;
		});
		const { session, mock } = h.create({
			mock: { responses: [{ content: ["Done."] }] },
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();
		await session.setTaskGoal("A goal that will be cleared.");
		await waitFor("the held acceptance", () => reviews === 1);

		session.clearTaskGoal();
		expect(session.taskGoalState).toBeUndefined();
		held.resolve({ kind: "pass" });
		await Bun.sleep(20);

		expect(reviews).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(session.taskGoalState).toBeUndefined();
	});

	it("replace while a verdict is held evaluates the replacement and never delivers the old continuation", async () => {
		const held = Promise.withResolvers<TaskGoalVerdict | undefined>();
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			if (reviews === 1) return held.promise;
			return undefined;
		});
		const { session, mock } = h.create({
			mock: { responses: [{ content: ["Done."] }, { content: ["Done."] }] },
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();
		await session.setTaskGoal("The old objective.");
		await waitFor("the old acceptance", () => reviews === 1);

		await session.setTaskGoal("The replacement objective.");
		expect(session.taskGoalState?.objective).toBe("The replacement objective.");
		// The old request still occupies the slot while the replacement run is idle.
		expect(reviews).toBe(1);

		held.resolve({ kind: "continue", message: "OLD-GOAL-CONTINUATION" });
		await waitFor("the replacement acceptance", () => reviews === 2);
		await Bun.sleep(10);

		expect(mock.calls).toHaveLength(2);
		expect(session.taskGoalState?.objective).toBe("The replacement objective.");
		expect(session.taskGoalState?.phase).not.toBe("complete");
		expect(userTexts(session.messages)).not.toContain("OLD-GOAL-CONTINUATION");
	});

	it("delivers an authorization verdict verbatim as a visible user message without approving the denied tool", async () => {
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			return reviews === 1 ? { kind: "authorization" } : undefined;
		});
		let deniedCalls = 0;
		const denied = stubTool("denied", async () => {
			deniedCalls++;
			throw new Error("permission denied by policy");
		});
		const userEvents: string[] = [];
		const { session, mock } = h.create({
			tools: [denied],
			mock: {
				responses: [
					{ content: [{ type: "toolCall", id: "denied-1", name: "denied", arguments: {} }] },
					{ content: ["I am blocked by a permission denial."] },
					{ content: ["Continued after the authorization message."] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") userEvents.push(textOf(event.message));
		});
		session.enableTaskGoal();

		// The mock's call log keeps the full context; read it after the authorization turn.
		await session.setTaskGoal("Finish the guarded release.");
		await waitFor("the authorization continuation request", () => mock.calls.length >= 3);
		await session.waitForIdle();
		await waitFor("the post-authorization review", () => reviews === 2);

		const continuation = mock.calls[2]?.context.messages ?? [];
		expect(
			continuation.filter(message => message.role === "user" && textOf(message) === TASK_GOAL_AUTHORIZATION),
		).toHaveLength(1);
		expect(userEvents.filter(text => text === TASK_GOAL_AUTHORIZATION)).toHaveLength(1);
		expect(userTexts(session.messages).filter(text => text === TASK_GOAL_AUTHORIZATION)).toHaveLength(1);
		// The fixed text authorizes the goal's scope; it does not fabricate an approval or retry the denied call.
		expect(deniedCalls).toBe(1);
		expect(JSON.stringify(session.messages)).toContain("permission denied by policy");
		expect(reviews).toBe(2);
	});

	it("delivers a concrete continue verdict as a real user message and starts the next turn with it", async () => {
		const continueText = "Add the missing release notes and rerun the acceptance tests.";
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			return reviews === 1 ? { kind: "continue", message: continueText } : undefined;
		});
		const userEvents: string[] = [];
		const { session, mock } = h.create({
			mock: { responses: [{ content: ["The release notes are still missing."] }, { content: ["Notes added."] }] },
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") userEvents.push(textOf(event.message));
		});
		session.enableTaskGoal();

		await session.setTaskGoal("Publish the release with notes.");
		await waitFor("the continuation request", () => mock.calls.length >= 2);
		await session.waitForIdle();
		await waitFor("the post-continuation review", () => reviews === 2);

		const continuationUsers = (mock.calls[1]?.context.messages ?? [])
			.filter(message => message.role === "user")
			.map(message => textOf(message));
		expect(continuationUsers).toContain(continueText);
		expect(userEvents.filter(text => text === continueText)).toHaveLength(1);
		expect(userTexts(session.messages).filter(text => text === continueText)).toHaveLength(1);
		expect(reviews).toBe(2);
	});
});
