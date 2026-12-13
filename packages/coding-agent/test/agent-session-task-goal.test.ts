import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import type { AgentMessage, StreamFn } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_GOAL_AUTHORIZATION, type TaskGoalVerdict } from "@oh-my-pi/pi-coding-agent/session/task-goal";
import * as taskGoalReview from "@oh-my-pi/pi-coding-agent/session/task-goal-review";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import unattendedBlock from "../src/prompts/goals/goal-autopilot-unattended.md" with { type: "text" };
import { initTheme } from "../src/ui/theme/service";

/** 缺项续办的送达文本：监督文本后空行原样追加无人值守指令块。指令块锚点句用于“不含块”的负向断言。 */
const BLOCK_ANCHOR = "禁止停下来等待用户决策";
function withUnattendedBlock(text: string): string {
	return text + "\n\n" + unattendedBlock;
}
import { assistantMessage, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { createModeTerminal } from "./helpers/mode-terminal";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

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

async function readLog(sessionManager: SessionManager) {
	await sessionManager.flush();
	return loadEntriesFromFile(sessionManager.getSessionFile()!, undefined, { throwIfMissing: true });
}

async function persistedUserTexts(sessionManager: SessionManager): Promise<string[]> {
	return (await readLog(sessionManager)).flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? [textOf(entry.message)] : [],
	);
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(1);
	}
}

function spyReview(handler: typeof taskGoalReview.reviewTaskGoal) {
	return vi.spyOn(taskGoalReview, "reviewTaskGoal").mockImplementation(handler);
}

describe("AgentSession task-goal lifecycle", () => {
	it("keeps a live acceptance through a locally handled extension command", async () => {
		const accepted = Promise.withResolvers<TaskGoalVerdict>();
		const reviewing = Promise.withResolvers<AbortSignal>();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const review = spyReview(async (_options, _objective, _reply, signal) => {
			reviewing.resolve(signal!);
			return accepted.promise;
		});
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const extensionRunner = await h.extensions(pi => {
			pi.registerCommand("hello", {
				description: "A local greeting",
				handler: async () => {
					entered.resolve();
					await release.promise;
				},
			});
		}, sessionManager);
		const { session, mock } = h.create({
			sessionManager,
			extensionRunner,
			settings: { "compaction.enabled": false },
		});
		await session.setTaskGoal("Finish the release.");
		const signal = await reviewing.promise;
		const local = session.prompt("/hello");
		try {
			await entered.promise;
			accepted.resolve({ kind: "pass" });
			expect(signal.aborted).toBe(false);
			expect(session.taskGoalState?.phase).toBe("checking");
		} finally {
			release.resolve();
			expect(await local).toBe(false);
		}
		await waitFor("the verdict after the local command", () => session.taskGoalState?.phase === "complete");
		expect(mock.calls).toHaveLength(1);
		expect(review).toHaveBeenCalledTimes(1);
	});

	it("delivers verbatim setup live without recording it, but persists identical ordinary input", async () => {
		const review = vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const firstReply = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
		const { session, mock } = h.create({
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
		const userEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") userEvents.push(textOf(event.message));
		});
		session.enableTaskGoal();
		const objective = "Run the cobalt release pipeline.\n- Acceptance: publish its signed report.";
		const run = session.setTaskGoal(objective);
		try {
			await firstReply.promise;
			await waitFor("the live user message event", () => userEvents.length > 0);
			expect(userTexts(mock.calls[0]!.context.messages)).toEqual([objective]);
			expect(userEvents).toEqual([objective]);
			// set 消息是目标原文本身，不追加指令块。
			expect(userEvents[0]).not.toContain(BLOCK_ANCHOR);
			expect(sessionManager.isSessionOnDisk()).toBe(false);
		} finally {
			releaseReply.resolve();
			await run;
		}
		await session.waitForIdle();
		// 监督请求只带目标与最后回复，不含无人值守指令块。
		await waitFor("the acceptance request", () => review.mock.calls.length > 0);
		for (const call of review.mock.calls) expect(String(call[1])).not.toContain(BLOCK_ANCHOR);

		const entries = await readLog(sessionManager);
		expect(entries.some(entry => entry.type === "message" && textOf(entry.message) === "Done.")).toBe(true);
		expect(entries.filter(entry => entry.type === "custom" && entry.customType === "task-goal")).toEqual([]);
		expect(entries.filter(entry => entry.type === "model_usage" && entry.purpose === "task-goal-review")).toEqual([]);
		expect(readFileSync(sessionManager.getSessionFile()!, "utf8")).not.toContain(
			JSON.stringify(objective).slice(1, -1),
		);
		session.clearTaskGoal();

		await session.prompt(objective);
		await session.waitForIdle();
		expect(await persistedUserTexts(sessionManager)).toEqual([objective]);
	});

	it("reopens legacy setup records and chat without restoring a goal or rewriting the JSONL", async () => {
		const review = vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const fixture = SessionManager.create(h.dir.path(), h.dir.path());
		const objective = "Legacy release objective.";
		const version = fixture.appendCustomEntry("task-goal", { kind: "set", objective });
		fixture.appendMessage({ role: "user", content: objective, timestamp: 1 });
		fixture.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "Legacy release response." }]));
		fixture.appendCustomEntry("task-goal", { kind: "state", version, phase: "pending" });
		await fixture.ensureOnDisk();
		await fixture.close();
		const file = fixture.getSessionFile()!;
		const original = readFileSync(file, "utf8");

		const sessionManager = await SessionManager.open(file, h.dir.path(), undefined, { throwIfMissing: true });
		const { session, mock } = h.create({ sessionManager, messages: sessionManager.buildSessionContext().messages });
		session.enableTaskGoal();
		await session.waitForIdle();
		expect(session.taskGoalState).toBeUndefined();
		expect(userTexts(session.messages)).toEqual([objective]);
		expect(mock.calls).toHaveLength(0);
		expect(review).not.toHaveBeenCalled();
		await sessionManager.flush();
		expect(readFileSync(file, "utf8")).toBe(original);
	});

	it("clears goals on new and switched sessions and does not restore them on return", async () => {
		vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
		const { session } = h.create({ sessionManager, mock: { handler: { content: ["Done."] } } });
		await session.setTaskGoal("Goal in the original session.");
		const original = sessionManager.getSessionFile()!;

		expect(await session.newSession()).toBe(true);
		expect(session.taskGoalState).toBeUndefined();
		await session.setTaskGoal("Goal in the new session.");
		const next = sessionManager.getSessionFile()!;

		expect(await session.switchSession(original, { keepModel: true })).toBe(true);
		expect(session.taskGoalState).toBeUndefined();
		expect(await session.switchSession(next, { keepModel: true })).toBe(true);
		expect(session.taskGoalState).toBeUndefined();
	});

	it("clears the goal on a successful history move and does not restore it on return", async () => {
		vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const { session } = h.create();
		await session.prompt("First round.");
		const earlier = session.sessionManager.getLeafId()!;
		await session.setTaskGoal("Goal on the later history.");
		const later = session.sessionManager.getLeafId()!;

		expect(await session.navigateTree(earlier, { exactLeaf: true })).toMatchObject({ cancelled: false });
		expect(session.sessionManager.getLeafId()).toBe(earlier);
		expect(session.taskGoalState).toBeUndefined();
		expect(await session.navigateTree(later, { exactLeaf: true })).toMatchObject({ cancelled: false });
		expect(session.sessionManager.getLeafId()).toBe(later);
		expect(session.taskGoalState).toBeUndefined();
	});

	it("starts one acceptance only after the final idle, not during a gated tool or a session_stop continuation", async () => {
		let reviews = 0;
		const reviewStarted = Promise.withResolvers<void>();
		const idleAtReview: boolean[] = [];
		const sessionRef: { current?: AgentSession } = {};
		const objective = "Ship the release.\nAcceptance: the release tests pass.";
		const finalReply = " \nAfter continuation.  ";
		const review = spyReview(async () => {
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
					{ content: [finalReply] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		sessionRef.current = session;
		session.enableTaskGoal();

		const run = session.setTaskGoal(objective);
		await toolEntered.promise;
		await Bun.sleep(10);
		expect(reviews).toBe(0);

		releaseTool.resolve();
		await run;
		await reviewStarted.promise;

		expect(reviews).toBe(1);
		expect(review.mock.calls[0]?.slice(1, 3)).toEqual([objective, finalReply]);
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
			spyReview(async (_options, _objective, _finalReply, signal) => {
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

			// A stale pass or continuation cannot complete the goal or start a turn.
			expect(mock.calls).toHaveLength(2);
			expect(session.taskGoalState?.phase).not.toBe("complete");
			expect(userTexts(session.messages).some(text => text.includes("STALE-CONTINUE-DELIVERY"))).toBe(false);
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
		expect(userTexts(session.messages).some(text => text.includes("OLD-GOAL-CONTINUATION"))).toBe(false);
	});

	it("delivers an authorization verdict verbatim as a visible user message without approving the denied tool", async () => {
		let reviews = 0;
		spyReview(async (_options, _objective, finalReply) => {
			reviews++;
			return finalReply === "I am blocked by a permission denial." ? { kind: "authorization" } : undefined;
		});
		let deniedCalls = 0;
		const denied = stubTool("denied", async () => {
			deniedCalls++;
			throw new Error("permission denied by policy");
		});
		const userEvents: string[] = [];
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
		const { session, mock } = h.create({
			sessionManager,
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
		expect(await persistedUserTexts(sessionManager)).toEqual([TASK_GOAL_AUTHORIZATION]);
		// 授权消息逐字等于固定原文且不追加指令块：任何含固定原文的送达文本都不得带块锚点句。
		for (const text of userTexts(session.messages).filter(text => text.includes(TASK_GOAL_AUTHORIZATION))) {
			expect(text).not.toContain(BLOCK_ANCHOR);
		}
		// The fixed text authorizes the goal's scope; it does not fabricate an approval or retry the denied call.
		expect(deniedCalls).toBe(1);
		expect(JSON.stringify(session.messages)).toContain("permission denied by policy");
		expect(reviews).toBe(2);
	});

	it("accepts the last visible text on the first check even when a later assistant message is empty", async () => {
		const objective = "Publish and verify the signed release.";
		const finalReply = "\nThe signed release is published and verified.  ";
		const review = spyReview(async () => ({ kind: "pass" }));
		const verify = stubTool("verify");
		const { session } = h.create({
			tools: [verify],
			mock: {
				responses: [
					{ content: [finalReply, { type: "toolCall", name: "verify", arguments: {} }] },
					{ content: [{ type: "thinking", thinking: "Internal discussion only." }] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		await session.setTaskGoal(objective);
		await waitFor("the acceptance to complete the goal", () => session.taskGoalState?.phase === "complete");

		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([[objective, finalReply]]);
	});

	it.each([
		["a prior success", "The report is published."],
		["an old permission request", "Please approve release access."],
	] as const)("leaves an invisible round pending after %s, even when a tool reports denial", async (_, older) => {
		const objective = "Publish the guarded release report.";
		const review = spyReview(async () => undefined);
		const denied = stubTool("denied", async () => {
			throw new Error("Permission denied by release policy.");
		});
		const { session } = h.create({
			tools: [denied],
			mock: {
				responses: [
					{ content: [older] },
					{ content: [{ type: "toolCall", name: "denied", arguments: {} }] },
					{ content: [{ type: "thinking", thinking: "Not a visible reply." }] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		await session.setTaskGoal(objective);
		await waitFor("the old round's result", () => session.taskGoalState?.phase === "pending");

		await session.prompt("Try the guarded work again.");
		await session.waitForIdle();
		await waitFor(
			"the new round's result",
			() => review.mock.calls.length === 2 && session.taskGoalState?.phase === "pending",
		);

		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([
			[objective, older],
			[objective, undefined],
		]);
		expect(
			session.messages.some(
				message => message.role === "toolResult" && textOf(message).includes("Permission denied"),
			),
		).toBe(true);
		expect(userTexts(session.messages)).not.toContain(TASK_GOAL_AUTHORIZATION);
	});

	it.each(["steer", "replace"] as const)("discards replies preceding a queued %s during the same run", async mode => {
		const toolEntered = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const gated = stubTool("gated", async () => {
			toolEntered.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "tool released" }] };
		});
		const review = spyReview(async () => undefined);
		const initial = "Ship the release.";
		const queued = "Publish only the release notes.";
		const { session } = h.create({
			tools: [gated],
			mock: {
				responses: [
					{ content: ["Please approve shipping.", { type: "toolCall", name: "gated", arguments: {} }] },
					{ content: [] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		const run = session.setTaskGoal(initial);
		try {
			await toolEntered.promise;
			if (mode === "steer") await session.steer(queued);
			else await session.setTaskGoal(queued, "steer");
		} finally {
			releaseTool.resolve();
			await run;
		}
		await session.waitForIdle();
		await waitFor("a pending verdict", () => session.taskGoalState?.phase === "pending");

		expect(userTexts(session.messages)).toContain(queued);
		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([
			[mode === "replace" ? queued : initial, undefined],
		]);
	});

	it("judges a replacement target only by replies produced after its set message arrives", async () => {
		const initial = "Ship the original release.";
		const replacement = "Ship only the replacement release.";
		const oldReply = "Original release progress.";
		const duringReplacementReply = "Still describing the original release.";
		const replacementReply = "The replacement release is published.";
		const review = spyReview(async () => ({ kind: "pass" }));
		const scripted = createMockModel({
			responses: [
				{ content: [oldReply, { type: "toolCall", name: "progress", arguments: {} }] },
				{ content: [replacementReply] },
			],
		});
		// The second response streams while the user replaces the goal, so it ends
		// before the queued set message is delivered. Only the third response answers
		// the replacement goal, and only it may be judged.
		const secondReplyStreaming = Promise.withResolvers<void>();
		const releaseSecondReply = Promise.withResolvers<void>();
		let calls = 0;
		const streamFn: StreamFn = (model, context, options) => {
			calls++;
			if (calls !== 2) return scripted.stream(model, context, options);
			const partial = assistantMessage(sonnet(), [{ type: "text", text: duringReplacementReply }]);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial });
				stream.push({ type: "text_start", contentIndex: 0, partial });
				stream.push({ type: "text_delta", contentIndex: 0, delta: duringReplacementReply, partial });
				secondReplyStreaming.resolve();
				void releaseSecondReply.promise.then(() => {
					stream.push({ type: "text_end", contentIndex: 0, content: duringReplacementReply, partial });
					stream.push({ type: "done", reason: "stop", message: partial });
				});
			});
			return stream;
		};
		const { session } = h.create({
			streamFn,
			tools: [stubTool("progress")],
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		const run = session.setTaskGoal(initial);
		await secondReplyStreaming.promise;
		await session.setTaskGoal(replacement, "steer");
		// The old reply that ended before the replacement was reset with the goal;
		// this one ends after it but before its set message reaches the transcript.
		expect(userTexts(session.messages)).not.toContain(replacement);
		releaseSecondReply.resolve();
		await run;
		await session.waitForIdle();
		await waitFor("the replacement acceptance", () => review.mock.calls.length > 0);

		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([[replacement, replacementReply]]);
		expect(session.taskGoalState?.phase).toBe("complete");
		expect(userTexts(session.messages)).toContain(replacement);
	});

	it("takes a queued set back on Esc, restoring ask and a fresh acceptance", async () => {
		const review = spyReview(async () => ({ kind: "pass" }));
		const firstStarted = Promise.withResolvers<void>();
		let calls = 0;
		const { session, mock } = h.create({
			mock: {
				handler: async () => {
					calls++;
					if (calls === 1) {
						firstStarted.resolve();
						return { content: ["still working"], delayMs: 60_000 };
					}
					return { content: [calls === 2 ? "Ordinary answer." : "Goal finished."] };
				},
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();
		const running = session.prompt("Start the long task.");
		await firstStarted.promise;

		const objective = "Ship the queued objective.";
		await session.setTaskGoal(objective, "steer");
		expect(session.taskGoalState?.phase).toBe("executing");

		// Esc: the editor takes the undelivered set message back. The goal must not
		// stay latched in `executing`, where `ask` stays suppressed forever.
		const restored = session.clearQueue({ forInterrupt: true });
		expect(restored.steering.map(message => message.text)).toContain(objective);
		expect(session.taskGoalState).toBeUndefined();
		expect(session.queuedMessageCount).toBe(0);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running.catch(() => {});

		// The withdrawn set message never reached the model, so nothing starts a goal.
		expect(mock.calls).toHaveLength(1);
		expect(review).not.toHaveBeenCalled();
		await session.prompt("Ordinary follow-up.");
		await session.waitForIdle();
		expect(review).not.toHaveBeenCalled();

		// A later goal owns a normal round and its own acceptance.
		await session.setTaskGoal("Publish the release notes.");
		await waitFor("the fresh acceptance", () => session.taskGoalState?.phase === "complete");
		expect(review.mock.calls.map(call => call[1])).toEqual(["Publish the release notes."]);
	});

	it.each([
		["pop", (session: AgentSession) => session.popLastQueuedMessage()],
		["take", (session: AgentSession) => session.takeQueuedMessage("Ship the queued objective.", "followUp")],
		[
			"identity withdrawal",
			(session: AgentSession) => {
				const message = session.agent.peekFollowUpQueue().at(-1);
				if (message) session.withdrawQueuedMessage(message);
			},
		],
		["group drop", (session: AgentSession) => session.dropQueuedMessages([...session.agent.peekFollowUpQueue()])],
	] as const)("clears the goal latch when a queued set is removed by %s", async (_, remove) => {
		const review = spyReview(async () => undefined);
		const firstStarted = Promise.withResolvers<void>();
		const { session } = h.create({
			mock: {
				handler: async () => {
					firstStarted.resolve();
					return { content: ["still working"], delayMs: 60_000 };
				},
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();
		const running = session.prompt("Start the long task.");
		await firstStarted.promise;
		await session.setTaskGoal("Ship the queued objective.", "followUp");
		expect(session.taskGoalState?.phase).toBe("executing");

		remove(session);
		expect(session.taskGoalState).toBeUndefined();
		expect(session.queuedMessageCount).toBe(0);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running.catch(() => {});
		expect(review).not.toHaveBeenCalled();
	});

	it("delivers a concrete continue verdict as a real user message and starts the next turn with it", async () => {
		const continueText = "Add the missing release notes and rerun the acceptance tests.";
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			return reviews === 1 ? { kind: "continue", message: continueText } : undefined;
		});
		const userEvents: string[] = [];
		const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
		const { session, mock } = h.create({
			sessionManager,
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
		// 缺项续办逐字等于监督文本 + 空行 + 指令块原文（裸监督文本不再单独送达）。
		const expected = withUnattendedBlock(continueText);
		expect(continuationUsers).toContain(expected);
		expect(continuationUsers).not.toContain(continueText);
		expect(userEvents.filter(text => text === expected)).toHaveLength(1);
		expect(userTexts(session.messages).filter(text => text === expected)).toHaveLength(1);
		expect(await persistedUserTexts(sessionManager)).toEqual([expected]);
		expect(reviews).toBe(2);
	});

	it("a resume abort does not pause the goal, but a genuine user interrupt still does", async () => {
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			return undefined;
		});
		let calls = 0;
		const firstStarted = Promise.withResolvers<void>();
		const thirdStarted = Promise.withResolvers<void>();
		const { session } = h.create({
			mock: {
				handler: async () => {
					calls++;
					if (calls === 1) {
						firstStarted.resolve();
						return { content: ["too late"], delayMs: 60_000 };
					}
					if (calls === 2) return { content: ["Resumed and done."] };
					thirdStarted.resolve();
					return { content: ["also too late"], delayMs: 60_000 };
				},
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();

		const run = session.setTaskGoal("Finish the objective.");
		await firstStarted.promise;
		// `.`/`c` continue interrupts the streaming turn with the user-interrupt
		// label, then immediately resumes it: that internal abort is not a manual
		// stop, so the goal must reach acceptance instead of persisting paused.
		await session.resume();
		await session.waitForIdle();
		await waitFor("the acceptance after resume", () => reviews === 1);
		await run;
		expect(session.taskGoalState?.phase).toBe("pending");
		expect(session.taskGoalState?.phase).not.toBe("paused");

		// The default abort semantics are unchanged for a real operator stop.
		const interrupted = session.prompt("Another round.");
		await thirdStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await interrupted.catch(() => {});
		await session.waitForIdle();
		expect(session.taskGoalState?.phase).toBe("paused");
	});

	it("keeps a goal paused when an older queued skill runs and resumes on a new skill invocation", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const review = spyReview(async () => ({ kind: "pass" }));
		const { session, mock } = h.create({
			mock: {
				responses: [
					async () => {
						started.resolve();
						await release.promise;
						return { content: ["Initial reply."] };
					},
					{ content: ["Queued skill reply."] },
					{ content: ["New skill reply."] },
				],
			},
			settings: { "compaction.enabled": false },
		});
		const skill = {
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "Run the skill.",
			display: true,
			attribution: "user" as const,
		};
		session.enableTaskGoal();
		const active = session.setTaskGoal("Finish the objective.");
		try {
			await started.promise;
			await session.promptCustomMessage(skill, { streamingBehavior: "followUp" });
			expect(session.pauseTaskGoal()).toBe(true);
		} finally {
			release.resolve();
			await active;
		}
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(session.messages.some(message => message.role === "custom" && textOf(message) === skill.content)).toBe(
			true,
		);
		expect(session.taskGoalState?.phase).toBe("paused");
		expect(review).not.toHaveBeenCalled();

		await session.promptCustomMessage(skill);
		await waitFor("acceptance after the new skill", () => session.taskGoalState?.phase === "complete");
		expect(review.mock.calls.map(call => call[2])).toEqual(["New skill reply."]);
	});

	it("delivers a scheduled prompt without resuming a paused goal, then resumes on manual input", async () => {
		const review = vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const { session, mock } = h.create({
			mock: {
				responses: [
					{ content: ["Initial reply."] },
					{ content: ["Scheduled reply."] },
					{ content: ["Manual reply."] },
				],
			},
		});
		session.enableTaskGoal();
		const objective = "Finish the objective.";
		await session.setTaskGoal(objective);
		await waitFor(
			"the initial acceptance to settle",
			() => review.mock.calls.length === 1 && session.taskGoalState?.phase === "pending",
		);
		expect(session.pauseTaskGoal()).toBe(true);

		const scheduledText = "Run the scheduled check.";
		session.scheduledPrompts.add(scheduledText, Date.now() - 1);
		session.scheduledPrompts.start();
		try {
			await waitFor("the scheduled prompt's model call", () => mock.calls.length === 2);
			await session.waitForRunEnd();
			expect(userTexts(mock.calls[1]!.context.messages)).toContain(scheduledText);
			expect(session.taskGoalState).toMatchObject({ objective, phase: "paused" });
			expect(review).toHaveBeenCalledTimes(1);
		} finally {
			session.scheduledPrompts.stop();
		}

		await session.prompt("Continue the objective now.");
		await waitFor(
			"acceptance after the manual reply",
			() => review.mock.calls.length === 2 && session.taskGoalState?.phase === "pending",
		);
		expect(review.mock.calls[1]?.[2]).toBe("Manual reply.");
	});

	it("a rewind abort leaves the stopped goal pending without auto-approval, and a new normal round evaluates it", async () => {
		let reviews = 0;
		spyReview(async () => {
			reviews++;
			return undefined;
		});
		const firstStarted = Promise.withResolvers<void>();
		let calls = 0;
		const { session } = h.create({
			mock: {
				handler: async () => {
					calls++;
					if (calls === 1) {
						firstStarted.resolve();
						return { content: ["Interrupted answer."], delayMs: 60_000 };
					}
					return { content: ["New round done."] };
				},
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		session.enableTaskGoal();

		// The rewind flow aborts the running primary before the optional summary
		// dialog; cancelling there must not leave the goal looking in-flight or
		// start an acceptance on the abandoned evidence.
		const run = session.setTaskGoal("Finish the rewound objective.").catch(() => {});
		await firstStarted.promise;
		await session.abortForRewind();
		await run;
		await session.waitForIdle();

		expect(session.taskGoalState).toMatchObject({
			objective: "Finish the rewound objective.",
			phase: "pending",
		});
		expect(session.taskGoalState?.phase).not.toBe("paused");
		await Bun.sleep(20);
		expect(reviews).toBe(0);
		expect(userTexts(session.messages)).not.toContain(TASK_GOAL_AUTHORIZATION);

		// A genuinely new round remains evaluated from the first acceptance.
		await session.prompt("A normal new round after the cancelled rewind.");
		await session.waitForIdle();
		await waitFor("the new round's acceptance", () => reviews === 1);
	});

	it("delivers the queued goal after cancelling the branch move that stopped its predecessor", async () => {
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const extensionRunner = await h.extensions(pi => {
			pi.on("session_before_tree", async () => ({ cancel: true }));
		}, sessionManager);
		const review = spyReview(async () => ({ kind: "pass" }));
		const { session, mock } = h.create({
			sessionManager,
			extensionRunner,
			mock: {
				responses: [
					{ content: ["Checkpoint."] },
					async () => {
						parked.resolve();
						await release.promise;
						return { content: ["Cancelled predecessor."] };
					},
					{ content: ["Goal delivered and finished."] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		await session.prompt("Establish a checkpoint.");
		const target = sessionManager.getLeafId()!;
		const running = session.prompt("Work in progress.");
		const objective = "This pending task goal must still run.";
		try {
			await parked.promise;
			await session.setTaskGoal(objective, "followUp");
			expect(userTexts(session.messages)).not.toContain(objective);
			release.resolve();
			const resume = await session.abortForRewind({ holdTaskGoalQueue: true });
			const leaf = sessionManager.getLeafId();
			expect(await session.navigateTree(target, { exactLeaf: true })).toMatchObject({ cancelled: true });
			expect(sessionManager.getLeafId()).toBe(leaf);
			expect(review).not.toHaveBeenCalled();
			expect(userTexts(session.messages)).not.toContain(objective);
			resume?.();
			await waitFor("the restored goal's acceptance", () => session.taskGoalState?.phase === "complete");
			expect(userTexts(mock.calls.at(-1)!.context.messages).at(-1)).toBe(objective);
			expect(review).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			await running;
		}
	});

	it("a cancelled rewind retains the goal but does not apply a late pass", async () => {
		const held = Promise.withResolvers<TaskGoalVerdict | undefined>();
		let signal: AbortSignal | undefined;
		const review = spyReview(async (_options, _objective, _finalReply, reviewSignal) => {
			signal = reviewSignal;
			return held.promise;
		});
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const extensionRunner = await h.extensions(pi => {
			pi.on("session_before_tree", async () => ({ cancel: true }));
		}, sessionManager);
		const { session, mock } = h.create({
			sessionManager,
			extensionRunner,
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		await session.prompt("Round before the goal.");
		const target = sessionManager.getLeafId()!;
		const objective = "A goal whose check must not outlive the rewind.";
		await session.setTaskGoal(objective);
		await waitFor("the held acceptance", () => signal !== undefined);
		const leafBefore = sessionManager.getLeafId();

		await session.abortForRewind();
		expect(await session.navigateTree(target, { exactLeaf: true })).toMatchObject({ cancelled: true });
		expect(sessionManager.getLeafId()).toBe(leafBefore);
		expect(signal?.aborted).toBe(true);

		held.resolve({ kind: "pass" });
		await Bun.sleep(0);
		expect(session.taskGoalState).toMatchObject({ objective, phase: "pending" });
		expect(review).toHaveBeenCalledTimes(1);
		expect(mock.calls).toHaveLength(2);
	});

	it("a partial history move discards stale acceptance and reviews fresh user rounds", async () => {
		const held = Promise.withResolvers<TaskGoalVerdict | undefined>();
		let signal: AbortSignal | undefined;
		const stale = "STALE-HISTORY-CONTINUATION";
		const oldReply = "Report from the old branch.";
		const freshReply = "Report from the new user round.";
		const review = spyReview(async (_options, _objective, finalReply, reviewSignal) => {
			if (finalReply === oldReply) {
				signal = reviewSignal;
				return held.promise;
			}
			return finalReply === freshReply ? { kind: "pass" } : undefined;
		});
		const tools = [stubTool("ask"), stubTool("verify")];
		const { session, mock } = h.create({
			tools,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			mock: {
				responses: [
					{ content: ["History checkpoint."] },
					{ content: [oldReply] },
					{ content: ["Background update after the failed move."] },
					{ content: [{ type: "toolCall", name: "verify", arguments: {} }] },
					{ content: [{ type: "thinking", thinking: "Not a visible reply." }] },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		await session.setVibeModeState({ enabled: true, workModeId: "team" });
		expect(session.getActiveToolNames()).toContain("ask");
		await session.prompt("Round before the goal.");
		const target = session.sessionManager.getLeafId()!;
		const objective = "Goal active before the failed history move.";
		await session.setTaskGoal(objective);
		await waitFor("the held acceptance", () => signal !== undefined);
		const liveBefore = [...session.messages];

		vi.spyOn(session.agent, "replaceMessages").mockImplementationOnce(() => {
			throw new Error("Failed to replace the live transcript.");
		});
		await expect(session.navigateTree(target, { exactLeaf: true })).rejects.toThrow(
			"Failed to replace the live transcript.",
		);
		expect(session.sessionManager.getLeafId()).toBe(target);
		expect(session.messages).toEqual(liveBefore);
		expect(session.taskGoalState?.objective).toBe(objective);
		expect(signal?.aborted).toBe(true);

		held.resolve({ kind: "continue", message: stale });
		await session.sendUserMessage("A background notification.", { attribution: "agent" });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(review).toHaveBeenCalledTimes(1);
		expect(session.getActiveToolNames()).not.toContain("ask");

		await session.prompt("A user round with no visible reply.");
		await session.waitForIdle();
		await waitFor("the empty round to leave the goal pending", () => session.taskGoalState?.phase === "pending");
		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([
			[objective, oldReply],
			[objective, undefined],
		]);

		mock.push({ content: [freshReply] });
		await session.prompt("A user round with fresh evidence.");
		await session.waitForIdle();
		await waitFor("the goal to complete on fresh evidence", () => session.taskGoalState?.phase === "complete");
		await waitFor("ask to return after completion", () => session.getActiveToolNames().includes("ask"));
		expect(review.mock.calls.map(call => call.slice(1, 3))).toEqual([
			[objective, oldReply],
			[objective, undefined],
			[objective, freshReply],
		]);
		expect(userTexts(session.messages).some(text => text.includes(stale))).toBe(false);
	});

	it("a rewind abort keeps paused and completed goals in their terminal phases", async () => {
		const review = vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const pausedSession = h.create({
			mock: { responses: [{ content: ["Done."] }] },
			settings: { "compaction.enabled": false, "retry.enabled": false },
		}).session;
		pausedSession.enableTaskGoal();
		await pausedSession.setTaskGoal("Keep this paused.");
		await pausedSession.waitForIdle();
		expect(pausedSession.pauseTaskGoal()).toBe(true);

		await pausedSession.abortForRewind();
		expect(pausedSession.taskGoalState?.phase).toBe("paused");

		review.mockResolvedValue({ kind: "pass" });
		const completedSession = h.create({
			mock: { responses: [{ content: ["Done."] }] },
			settings: { "compaction.enabled": false, "retry.enabled": false },
		}).session;
		completedSession.enableTaskGoal();
		await completedSession.setTaskGoal("Complete this goal.");
		await waitFor("the completed goal", () => completedSession.taskGoalState?.phase === "complete");

		await completedSession.abortForRewind();
		expect(completedSession.taskGoalState?.phase).toBe("complete");
	});

	it("runs the deferred acceptance exactly once when the primary run ended while detached", async () => {
		const review = vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue({ kind: "pass" });
		const firstReply = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const { session } = h.create({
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
		const run = session.setTaskGoal("Finish while detached.");
		try {
			await firstReply.promise;
			session.suspendTaskGoal();
			releaseReply.resolve();
			await run;
			await session.waitForIdle();
			expect(review).toHaveBeenCalledTimes(0);

			session.enableTaskGoal();
			await waitFor("the deferred acceptance", () => session.taskGoalState?.phase === "complete");
			expect(review).toHaveBeenCalledTimes(1);

			// A second detach/attach cycle must not replay the acceptance.
			session.suspendTaskGoal();
			session.enableTaskGoal();
			await session.waitForIdle();
			expect(review).toHaveBeenCalledTimes(1);
		} finally {
			releaseReply.resolve();
			await run.catch(() => {});
		}
	});
});

describe("AgentSession task-goal ask", () => {
	const kit = new LeanSessionKit("pi-task-goal-ask-", { keys: ["openai"] });
	const recommended = '<form><label>Store <input name="store" required value="sqlite"></label></form>';
	const noRecommendation = '<form><label>Store <input name="store" required></label></form>';
	const timedOut = { data: { store: "unsent-draft" }, timedOut: true };
	const done = { content: ["Done."] };
	const ask = (id: string, html = recommended): MockResponse => ({
		content: [{ type: "toolCall", id, name: "ask", arguments: { html } }],
	});

	afterEach(() => kit.disposeSessions());
	afterAll(() => kit[Symbol.asyncDispose]());

	async function openSession(
		responses: MockResponse[],
		dialogs: Pick<ExtensionUIContext, "formDialog"> & Partial<Pick<ExtensionUIContext, "select">>,
	) {
		const review = spyReview(async () => undefined);
		const { session, setToolUIContext } = await kit.create({
			hasUI: true,
			toolNames: ["ask", "bash"],
			settings: Settings.isolated({
				"ask.notify": "off",
				"ask.timeout": 30,
				"compaction.enabled": false,
				"retry.enabled": false,
				"tools.approvalMode": "yolo",
				"tools.approval": { bash: "prompt" },
			}),
		});
		const ui = Object.assign(
			createNoOpUIContext(() => false),
			dialogs,
		);
		setToolUIContext(ui, true);
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {}, uiContext: ui });
		const mock = createMockModel({ responses, handler: done });
		session.agent.streamFn = mock.stream;
		session.enableTaskGoal();
		return { session, mock, review };
	}

	function resultOf(session: AgentSession, id: string) {
		const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === id);
		if (!result) throw new Error(`Missing result for ${id}`);
		return result;
	}

	it("runs a real ask before /task-goal set, refuses a forced ask while the goal is active, and does not take over other policies", async () => {
		initTheme();
		await Settings.init({ inMemory: true, cwd: kit.dir.path(), overrides: { "ask.timeout": 30 } });
		h.defer(resetSettingsForTest);
		const select = vi.fn<ExtensionUIContext["select"]>(async () => "Deny");
		const manual = recommended.replace("Store", "Backup store");
		const formDialogs: string[] = [];
		const finalReply = "I configured SQLite and finished the release.";
		const { session, mock, review } = await openSession(
			[
				ask("before"),
				done,
				ask("recommended"),
				{ content: [finalReply] },
				ask("unanswered", noRecommendation),
				done,
				ask("repeated", noRecommendation),
				done,
				ask("manual", manual),
				done,
				{ content: [{ type: "toolCall", id: "approval", name: "bash", arguments: { command: "echo approved" } }] },
				done,
				ask("plan"),
				done,
			],
			{
				select,
				formDialog: async (html, options) => {
					formDialogs.push(html);
					return html === manual || options?.timeout === undefined ? { data: { store: "user-choice" } } : timedOut;
				},
			},
		);

		await session.prompt("Ask before setting a goal.");
		expect(textOf(resultOf(session, "before"))).toContain('"store": "unsent-draft"');
		const formsBeforeGoal = formDialogs.length;

		const term = createModeTerminal();
		h.defer(() => term.dispose());
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		const setupCall = mock.calls.length;
		const objective = "Choose a store and finish the release.";
		try {
			await session.setVibeModeState({ enabled: true, workModeId: "team" });
			const handled = await executeBuiltinSlashCommand(`/task-goal set ${objective}`, {
				ctx: mode,
				draftDetached: true,
			});
			expect(handled).toBe(true);
			await waitFor("the goal acceptance after ask", () => review.mock.calls.length > 0);
			await session.waitForIdle();
			// The goal-executing round scripted an ask: with the tool withdrawn no form
			// may be opened for it, whether the call errors or never reaches a tool.
			expect(formDialogs).toHaveLength(formsBeforeGoal);
		} finally {
			// Release the terminal preview waiter; subsequent tools use the SDK's test UI.
			mode.stop();
		}
		session.enableTaskGoal();
		// 模型上下文可能给这条 steer 包 interjection 提示，故按“包含原文”断言；
		// 会话记录里的 set 消息本体逐字等于原文（首个用例已钉），两者都不带指令块。
		expect(userTexts(mock.calls[setupCall]!.context.messages)).toContainEqual(expect.stringContaining(objective));
		for (const text of userTexts(session.messages).filter(text => text.includes(objective))) {
			expect(text).not.toContain(BLOCK_ANCHOR);
		}
		for (const call of review.mock.calls) {
			expect(String(call[1])).not.toContain(BLOCK_ANCHOR);
			expect(String(call[2] ?? "")).not.toContain(BLOCK_ANCHOR);
		}
		// 进行中的 task-goal（本轮验收后 pending）关闭 ask：后续表单、审批与计划段必须
		// 移到清目标之后，否则 ask 工具不在 roster、计划模式也与未完成目标互斥。
		await waitFor("ask to be withdrawn while the goal is pending", () => {
			return !session.getActiveToolNames().includes("ask");
		});
		await session.setVibeModeState(undefined);
		await waitFor("ask to return after leaving Team", () => session.getActiveToolNames().includes("ask"));

		await session.prompt("Ask a form without a recommendation.");
		await session.prompt("Repeat that same unanswered form.");

		await session.prompt("Answer the backup store form manually.");
		expect(textOf(resultOf(session, "manual"))).toContain('User answers:\n{\n  "store": "user-choice"');

		await session.prompt("Run a command that still needs approval.");
		expect(select).toHaveBeenCalledTimes(1);
		expect(resultOf(session, "approval")).toMatchObject({ isError: true });
		expect(textOf(resultOf(session, "approval"))).toContain("denied by user");

		// 目标已在上方清除：计划模式与未完成 task-goal 互斥，此段在清除后才成立，ask 按普通规则在场。
		session.setPlanModeState({ enabled: true, planFilePath: kit.dir.join("plan.md") });
		await session.prompt("Ask in plan mode.");
		// Plan mode may continue after the plain-text reply to request another decision.
		await session.waitForIdle();
		expect(textOf(resultOf(session, "plan"))).toContain('"store": "user-choice"');
		session.setPlanModeState(undefined);

		session.clearTaskGoal();
		// Only offer this tool call after the plan loop has settled and the goal is cleared.
		mock.push(ask("after"));
		await session.prompt("Ask after clearing the goal.");
		expect(textOf(resultOf(session, "after"))).toContain('"store": "unsent-draft"');
	});
});
