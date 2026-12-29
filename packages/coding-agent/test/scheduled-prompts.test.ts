/**
 * Contract: `/schedule` resolves its time argument, and the session's scheduler sends each prompt as a
 * user turn once due (behind a running turn), keeps it across a reopen of the session file, and never
 * sends a cancelled one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { scheduler as eventLoop } from "node:timers/promises";
import type { UsageLimit } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { COST_GATE_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	BUSY_RETRY_MS,
	PromptScheduler,
	RESET_GRACE_MS,
	type ScheduledPrompt,
	type ScheduledPromptDelivery,
	type ScheduledPromptsEntryData,
	type SchedulerClock,
	resolveRateLimitResetAt,
	resolveScheduleWhen,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createExtensionSession, createTestSession, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const MIN = 60_000;
const HOUR = 60 * MIN;
const noReset = async (): Promise<number | undefined> => undefined;

describe("resolveScheduleWhen", () => {
	const now = new Date(2026, 10, 30, 23, 50, 0, 0).getTime();

	it.each([
		{ when: "2h30m", dueAt: now + 2 * HOUR + 30 * MIN },
		{ when: "45m", dueAt: now + 45 * MIN },
		{ when: "1d2h", dueAt: now + 26 * HOUR },
		{ when: "23:55", dueAt: new Date(2026, 10, 30, 23, 55).getTime() },
		// Past today's time: the next occurrence is after midnight.
		{ when: "00:10", dueAt: new Date(2026, 11, 1, 0, 10).getTime() },
		{ when: "23:50", dueAt: new Date(2026, 11, 1, 23, 50).getTime() },
		{ when: "7:30am", dueAt: new Date(2026, 11, 1, 7, 30).getTime() },
		{ when: "12am", dueAt: new Date(2026, 11, 1, 0, 0).getTime() },
	])("$when resolves to its due time", async ({ when, dueAt }) => {
		expect(await resolveScheduleWhen(when, now, noReset)).toEqual({ dueAt });
	});

	it.each(["0m", "25:00", "13pm", "5", "soon"])("rejects %s", async when => {
		expect(await resolveScheduleWhen(when, now, noReset)).toMatchObject({ kind: "invalid" });
	});

	it("reset waits for the known reset time, plus a grace period", async () => {
		const resetAt = now + 3 * HOUR;
		expect(await resolveScheduleWhen("reset", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
		expect(await resolveScheduleWhen("limit", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
	});

	it("reset is refused when omp does not know the reset time", async () => {
		expect(await resolveScheduleWhen("reset", now, noReset)).toMatchObject({ kind: "unknown-reset" });
		// A reset already behind us is no answer either.
		expect(await resolveScheduleWhen("reset", now, async () => now - MIN)).toMatchObject({
			kind: "unknown-reset",
		});
	});
});

describe("resolveRateLimitResetAt", () => {
	const nowMs = 1_000_000_000;
	const limit = (windowId: string, usedFraction: number, resetsAt: number): UsageLimit => ({
		id: windowId,
		label: windowId,
		scope: { provider: "anthropic", windowId },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { usedFraction, unit: "percent" },
	});

	it("waits for the latest of the exhausted windows and known blocks", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [nowMs + 2 * HOUR, undefined],
				limits: [limit("5h", 1, nowMs + HOUR), limit("7d", 1, nowMs + 50 * HOUR), limit("1h", 0.2, nowMs + MIN)],
			}),
		).toBe(nowMs + 50 * HOUR);
	});

	it("with nothing exhausted, is the soonest window reset", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [],
				limits: [limit("7d", 0.6, nowMs + 50 * HOUR), limit("5h", 0.4, nowMs + 2 * HOUR)],
			}),
		).toBe(nowMs + 2 * HOUR);
	});

	it("is unknown without blocks or future window resets", () => {
		expect(
			resolveRateLimitResetAt({ nowMs, blockedUntil: [nowMs - MIN], limits: [limit("5h", 1, nowMs - MIN)] }),
		).toBeUndefined();
	});
});

function manualClock(now = Date.now()) {
	const timers = new Set<{ at: number; fire: () => Promise<void> }>();
	const clock: SchedulerClock = {
		now: () => now,
		setTimer: (fire, delayMs) => {
			const timer = { at: now + delayMs, fire };
			timers.add(timer);
			return () => timers.delete(timer);
		},
	};
	return {
		clock,
		async advance(ms: number, session?: AgentSession): Promise<void> {
			now += ms;
			for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
				if (timer.at <= now && timers.delete(timer)) await timer.fire();
			}
			if (session) await session.waitForAdmittedSubmissions();
		},
	};
}

/** Scheduler over an empty session and a clock that moves only through `advance`. */
function fakeScheduler(deliver: (prompt: ScheduledPrompt) => ScheduledPromptDelivery) {
	const { clock, advance } = manualClock(0);
	const snapshots: ScheduledPromptsEntryData[] = [];
	const delivered: string[] = [];
	const scheduler = new PromptScheduler({
		entries: () => [],
		persist: data => {
			snapshots.push(data);
		},
		deliver: async prompt => {
			const outcome = deliver(prompt);
			if (outcome === "done") delivered.push(prompt.text);
			return outcome;
		},
		clock,
	});
	return { scheduler, delivered, advance, persisted: () => snapshots.at(-1) };
}

describe("PromptScheduler", () => {
	it("sends each prompt once due, soonest first, and only once started", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.add("later", 10 * MIN);
		scheduler.add("sooner", 5 * MIN);
		await advance(20 * MIN);
		expect(delivered).toEqual([]);

		scheduler.start();
		await advance(0);
		expect(delivered).toEqual(["sooner", "later"]);
		expect(scheduler.prompts).toEqual([]);
		expect(persisted()?.prompts).toEqual([]);
	});

	it("waits for its due time", async () => {
		const { scheduler, delivered, advance } = fakeScheduler(() => "done");
		scheduler.start();
		scheduler.add("hello", 5 * MIN);
		await advance(5 * MIN - 1);
		expect(delivered).toEqual([]);
		await advance(1);
		expect(delivered).toEqual(["hello"]);
	});

	it("keeps a due prompt while the session is busy and offers it again", async () => {
		let busy = true;
		const { scheduler, delivered, advance } = fakeScheduler(() => (busy ? "busy" : "done"));
		scheduler.start();
		scheduler.add("hello", MIN);
		await advance(MIN);
		expect(delivered).toEqual([]);
		expect(scheduler.prompts.map(prompt => prompt.text)).toEqual(["hello"]);
		busy = false;
		await advance(BUSY_RETRY_MS);
		expect(delivered).toEqual(["hello"]);
	});

	it("never sends a cancelled prompt", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.start();
		const cancelled = scheduler.add("cancel me", MIN);
		scheduler.add("keep me", 2 * MIN);
		expect(scheduler.cancel(cancelled.id)).toBe(true);
		expect(scheduler.cancel(cancelled.id)).toBe(false);
		expect(persisted()?.prompts.map(prompt => prompt.text)).toEqual(["keep me"]);
		await advance(2 * MIN);
		expect(delivered).toEqual(["keep me"]);
	});
});

function parkResponse(text: string) {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: gate.resolve,
		respond: async (): Promise<MockResponse> => {
			entered.resolve();
			await gate.promise;
			return { content: [text] };
		},
	};
}

async function queueDueSchedule(
	session: AgentSession,
	time: { clock: SchedulerClock; advance(ms: number): Promise<void> },
	text: string,
	onQueued?: () => void,
): Promise<ScheduledPrompt> {
	let published = false;
	const unsubscribe = session.agent.onQueueChange(() => {
		if (!session.getQueuedMessages().followUp.includes(text)) return;
		published = true;
		unsubscribe();
		onQueued?.();
	});
	try {
		const scheduled = session.scheduledPrompts.add(text, time.clock.now());
		session.scheduledPrompts.start();
		await time.advance(0);
		expect(published).toBe(true);
		return scheduled;
	} finally {
		unsubscribe();
	}
}

type LoadedCommand = AgentSession["customCommands"][number];

function commandFixture(name: string, execute: LoadedCommand["command"]["execute"]): LoadedCommand {
	return { path: name, resolvedPath: name, source: "bundled", command: { name, description: name, execute } };
}

describe("AgentSession scheduled prompts", () => {
	it("consumes local and failed commands once without forwarding their text to the model", async () => {
		const time = manualClock();
		const calls: string[] = [];
		const record = async (kind: string, args?: string): Promise<undefined> => {
			calls.push(`${kind} ${args}`);
			if (args === "fail") throw new Error(`${kind} failure`);
			return undefined;
		};
		const local = commandFixture("local-ts", (_args, _ctx, raw) => record("ts", raw));
		const { session, mock } = await createExtensionSession(
			pi => {
				pi.registerCommand("local-ext", { handler: args => record("ext", args) });
			},
			{ config: { scheduledPromptClock: time.clock, customCommands: [local] } },
		);
		for (const action of ["ext ok", "ext fail", "ts ok", "ts fail"]) {
			session.scheduledPrompts.add(`/local-${action}`, time.clock.now());
		}
		session.scheduledPrompts.start();
		await time.advance(0, session);
		await time.advance(BUSY_RETRY_MS, session);
		expect(calls).toEqual(["ext ok", "ext fail", "ts ok", "ts fail"]);
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(mock.calls).toEqual([]);
	});

	it("returns a schedule stopped during turn setup instead of resending on the busy timer", async () => {
		const time = manualClock();
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, mock } = await createExtensionSession(
			pi => {
				pi.on("before_agent_start", async () => {
					preparing.resolve();
					await release.promise;
				});
			},
			{ config: { scheduledPromptClock: time.clock }, responses: [{ content: ["unexpected retry"] }] },
		);
		const drafts: string[] = [];
		session.setPromptDropped(prompt => {
			drafts.push(prompt.text);
			prompt.acceptScheduledHandback?.();
		});
		session.scheduledPrompts.add("stop before dispatch", time.clock.now());
		session.scheduledPrompts.start();
		const ticking = time.advance(0);
		await preparing.promise;
		const stopped = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await Promise.all([ticking, stopped]);
		await time.advance(BUSY_RETRY_MS, session);
		expect(drafts).toEqual(["stop before dispatch"]);
		expect(mock.calls).toEqual([]);
		expect(session.scheduledPrompts.prompts).toEqual([]);
	});

	it("keeps old and newly queued next-turn extension messages after cancelling a preparing schedule", async () => {
		const time = manualClock();
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const first = "Context queued before the timer";
		const second = "Context queued while the timer was preparing";
		const { session, mock } = await createExtensionSession(
			pi => {
				pi.on("before_agent_start", async event => {
					if (event.prompt !== "cancel this schedule") return;
					preparing.resolve();
					await release.promise;
				});
			},
			{
				config: { scheduledPromptClock: time.clock },
				agent: { convertToLlm },
				responses: [{ content: ["manual answer"] }],
			},
		);
		const enqueue = (text: string) =>
			session.sendCustomMessage(
				{
					content: text,
					customType: "next-turn-test",
					display: false,
				},
				{ deliverAs: "nextTurn" },
			);
		await enqueue(first);
		const scheduled = session.scheduledPrompts.add("cancel this schedule", time.clock.now());
		session.scheduledPrompts.start();
		const ticking = time.advance(0);
		try {
			await preparing.promise;
			await enqueue(second);
			expect(session.scheduledPrompts.cancel(scheduled.id)).toBe(true);
		} finally {
			release.resolve();
			await ticking;
		}
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		await session.prompt("manual follow-up");
		const sent = JSON.stringify(mock.calls[0]?.context.messages);
		expect(sent).not.toContain(scheduled.text);
		expect(sent).toContain(first);
		expect(sent).toContain(second);
		expect(sent.indexOf(first)).toBeLessThan(sent.indexOf(second));
	});

	it("retires only acknowledged hard-cap handbacks without repeatedly refusing an unclaimed schedule", async () => {
		const time = manualClock();
		const { session, mock } = createTestSession({
			config: { scheduledPromptClock: time.clock },
			settings: { "session.maxCost": 1 },
		});
		session.costGate.record(2);
		const refusals: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) refusals.push(event.message);
		});
		const accepted: string[] = [];
		session.setPromptDropped(prompt => {
			if (prompt.text !== "editor accepted this") return;
			accepted.push(prompt.text);
			prompt.acceptScheduledHandback?.();
		});
		const pending = session.scheduledPrompts.add("host did not accept this", time.clock.now());
		session.scheduledPrompts.add("editor accepted this", time.clock.now() + BUSY_RETRY_MS);
		session.scheduledPrompts.start();
		try {
			await time.advance(0, session);
			await time.advance(BUSY_RETRY_MS, session);
			await time.advance(2 * BUSY_RETRY_MS, session);

			expect(accepted).toEqual(["editor accepted this"]);
			expect(session.scheduledPrompts.prompts).toEqual([pending]);
			expect(refusals).toHaveLength(2);
			expect(mock.calls).toEqual([]);
		} finally {
			unsubscribe();
			session.scheduledPrompts.stop();
		}
	});

	it.each([
		["editor takes the handback", true],
		["handback left unclaimed", false],
	] as const)("hands a no-credential failure back once and never resends it (%s)", async (_, accept) => {
		const time = manualClock();
		const { session, mock } = createTestSession({
			sessionManager: "persisted",
			config: { scheduledPromptClock: time.clock },
			settings: { "retry.modelFallback": false },
			responses: [{ content: ["should never be sent"] }],
		});
		session.modelRegistry.getApiKey = async () => undefined;
		const dropped: { text: string; reason?: string }[] = [];
		session.setPromptDropped(prompt => {
			dropped.push({ text: prompt.text, reason: prompt.reason });
			if (accept) prompt.acceptScheduledHandback?.();
		});
		const scheduled = session.scheduledPrompts.add("needs a key", time.clock.now());
		session.scheduledPrompts.start();
		try {
			await time.advance(0, session);
			expect(dropped).toHaveLength(1);
			expect(dropped[0]).toMatchObject({ text: scheduled.text });
			expect(dropped[0]?.reason).toContain("No API key");
			expect(session.scheduledPrompts.prompts).toEqual([]);
			expect(mock.calls).toHaveLength(0);

			// Credentials arrive later: a stale prompt must not fire on a busy retry.
			session.modelRegistry.getApiKey = async () => "test-key";
			await time.advance(BUSY_RETRY_MS, session);
			expect(dropped).toHaveLength(1);
			expect(mock.calls).toHaveLength(0);
		} finally {
			session.scheduledPrompts.stop();
		}
		const file = session.sessionManager.getSessionFile()!;
		await session.dispose();
		const reopened = createTestSession({
			sessionManager: await SessionManager.open(file),
			config: { scheduledPromptClock: time.clock },
			responses: [{ content: ["unexpected send"] }],
		});
		const drafts: string[] = [];
		reopened.session.setPromptDropped(prompt => {
			drafts.push(prompt.text);
			prompt.acceptScheduledHandback?.();
		});
		reopened.session.scheduledPrompts.start();
		await time.advance(0, reopened.session);
		expect(drafts).toEqual(accept ? [] : [scheduled.text]);
		expect(reopened.mock.calls).toEqual([]);
	});

	it.each([false, true])("retries transformed input without rerunning the command (reopen: %s)", async reopen => {
		const time = manualClock();
		let executions = 0;
		const open = (sessionManager: SessionManager | "persisted") =>
			createTestSession({
				sessionManager,
				config: {
					scheduledPromptClock: time.clock,
					customCommands: [
						commandFixture("transform", async () => {
							executions++;
							return "transformed payload";
						}),
					],
				},
				responses: [{ content: ["delivered eventually"] }],
			});
		let { session, mock } = open("persisted");
		const getApiKey = session.modelRegistry.getApiKey.bind(session.modelRegistry);
		let lookups = 0;
		session.modelRegistry.getApiKey = async (...args) => {
			if (++lookups === 1) throw new Error("transient setup failure");
			return getApiKey(...args);
		};
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const scheduled = session.scheduledPrompts.add("/transform", time.clock.now());
		session.scheduledPrompts.start();
		try {
			await time.advance(0, session);
			expect(dropped).toEqual([]);
			expect(session.scheduledPrompts.prompts.map(prompt => prompt.id)).toEqual([scheduled.id]);
			expect(mock.calls).toHaveLength(0);
			if (reopen) {
				const file = session.sessionManager.getSessionFile()!;
				await session.dispose();
				({ session, mock } = open(await SessionManager.open(file)));
				expect(session.scheduledPrompts.prompts[0]?.text).toBe("/transform");
				session.scheduledPrompts.start();
			}
			await time.advance(BUSY_RETRY_MS, session);
			await session.waitForRunEnd();
			expect(mock.calls).toHaveLength(1);
			expect(executions).toBe(1);
			expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("transformed payload");
			expect(session.scheduledPrompts.prompts).toEqual([]);
		} finally {
			session.scheduledPrompts.stop();
		}
	});

	it("survive reopening the session file, and ids keep counting", async () => {
		const first = createTestSession({ sessionManager: "persisted" });
		const dueAt = Date.now() + HOUR;
		first.session.scheduledPrompts.add("one", dueAt);
		first.session.scheduledPrompts.add("two", dueAt + MIN);
		expect(first.session.scheduledPrompts.cancel(1)).toBe(true);
		await first.sessionManager.flush();
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");

		const reopened = await SessionManager.open(file);
		const second = createTestSession({ sessionManager: reopened });
		expect(second.session.scheduledPrompts.prompts.map(({ id, text, dueAt }) => ({ id, text, dueAt }))).toEqual([
			{ id: 2, text: "two", dueAt: dueAt + MIN },
		]);
		expect(second.session.scheduledPrompts.add("three", dueAt).id).toBe(3);
	});

	it("queues a due prompt behind the running turn as the user's next turn", async () => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const held = async (): Promise<MockResponse> => {
			reached.resolve();
			await gate.promise;
			return { content: ["first answer"] };
		};
		const { session } = createTestSession({ responses: [held, { content: ["second answer"] }] });
		const running = session.prompt("first");
		await reached.promise;

		session.scheduledPrompts.add("scheduled hello", Date.now() - 1);
		session.scheduledPrompts.start();
		while (session.getQueuedMessages().followUp.length === 0) await eventLoop.yield();
		expect(session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["scheduled hello"]);

		gate.resolve();
		await running;
		while (session.isStreaming || session.scheduledPrompts.prompts.length > 0) await eventLoop.yield();
		const turns = session.messages
			.filter(message => message.role === "user" || message.role === "assistant")
			.map(message => {
				const content = message.content;
				return typeof content === "string"
					? content
					: content.map(part => ("text" in part ? part.text : "")).join("");
			});
		expect(turns).toEqual(["first", "first answer", "scheduled hello", "second answer"]);
	});

	it.each([false, true])(
		"recalls a dequeued schedule during provider setup (unrelated input: %s)",
		async keepOther => {
			const time = manualClock();
			const parked = parkResponse("first answer");
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const companion = "context prepared for the cancelled schedule";
			const retainedContext = "context prepared for the remaining follow-up";
			const { session, sessionManager, mock } = createTestSession({
				sessionManager: "persisted",
				config: { scheduledPromptClock: time.clock },
				responses: [parked.respond, { content: ["second answer"] }],
			});
			session.agent.setFollowUpMode("all");
			const prepare = session.agent.prepareQueuedMessages!;
			session.agent.prepareQueuedMessages = async (...args) => {
				const preparation = await prepare(...args);
				return {
					commit: () => {
						const additional = preparation?.commit();
						if (preparation && additional === undefined) return undefined;
						const containsSchedule = args[0].some(message =>
							JSON.stringify(message).includes("cancel this after dequeue"),
						);
						return [
							...(additional ?? []),
							{
								role: "developer",
								content: containsSchedule ? companion : retainedContext,
								timestamp: Date.now(),
							},
						];
					},
				};
			};
			const getApiKey = session.agent.getApiKey;
			let lookups = 0;
			session.agent.getApiKey = async model => {
				if (++lookups === 2) {
					preparing.resolve();
					await release.promise;
				}
				return getApiKey?.(model);
			};

			const running = session.prompt("previous task");
			try {
				await parked.entered;
				const scheduled = await queueDueSchedule(session, time, "cancel this after dequeue");
				const cancelled = session.agent.peekFollowUpQueue().at(-1)!;
				const unrelated = { role: "user", content: "keep this follow-up", timestamp: Date.now() } as const;
				if (keepOther) session.agent.followUp(unrelated);
				parked.release();
				await preparing.promise;
				expect(session.agent.peekFollowUpQueue()).toEqual([]);
				expect(session.agent.peekDeliveringMessages("followUp")).toContain(cancelled);

				expect(session.scheduledPrompts.cancel(scheduled.id)).toBe(true);
				release.resolve();
				await running;
				await session.waitForRunEnd();
				await time.advance(BUSY_RETRY_MS);

				expect(mock.calls).toHaveLength(keepOther ? 2 : 1);
				const sent = JSON.stringify(mock.calls.map(call => call.context.messages));
				expect(sent).not.toContain(scheduled.text);
				expect(sent).not.toContain(companion);
				if (keepOther) {
					expect(sent).toContain(unrelated.content);
					expect(sent).toContain(retainedContext);
					expect(session.messages).toContain(unrelated);
				}
				expect(session.messages).not.toContain(cancelled);
				expect(sessionManager.getEntriesView()).not.toContainEqual(
					expect.objectContaining({ type: "message", scheduledPromptId: scheduled.id }),
				);
				await sessionManager.flush();
				const reopened = createTestSession({
					sessionManager: await SessionManager.open(sessionManager.getSessionFile()!),
				});
				expect(reopened.session.scheduledPrompts.prompts).toEqual([]);
			} finally {
				parked.release();
				release.resolve();
				session.scheduledPrompts.stop();
			}
		},
	);

	it("keeps a schedule's history if cancellation arrives as the provider call opens", async () => {
		const time = manualClock();
		const parked = parkResponse("first answer");
		const { session, sessionManager, mock } = createTestSession({
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond, { content: ["scheduled answer"] }],
		});
		let scheduled: ScheduledPrompt | undefined;
		const atDispatch: boolean[] = [];
		const stream = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			if (scheduled) {
				atDispatch.push(session.agent.peekDeliveringMessages("followUp").length === 1);
				atDispatch.push(session.scheduledPrompts.cancel(scheduled.id));
			}
			return stream(model, context, options);
		};
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			scheduled = await queueDueSchedule(session, time, "already on the wire");
			parked.release();
			await running;
			await session.waitForRunEnd();

			expect(atDispatch).toEqual([true, true]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain(scheduled.text);
			expect(sessionManager.getEntriesView()).toContainEqual(
				expect.objectContaining({ type: "message", scheduledPromptId: scheduled.id }),
			);
			expect(session.scheduledPrompts.prompts).toEqual([]);
		} finally {
			parked.release();
			session.scheduledPrompts.stop();
		}
	});

	it("does not redispatch a scheduled prompt promoted to steering before it reaches the transcript", async () => {
		const time = manualClock();
		const parked = parkResponse("first answer");
		const { session, sessionManager } = createTestSession({
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond, { content: ["scheduled answer"] }],
		});
		onDispose(parked.release);
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			const scheduled = await queueDueSchedule(session, time, "one promoted delivery");
			expect(session.promoteQueuedMessage(scheduled.text)).toBe(true);
			await time.advance(BUSY_RETRY_MS);
			expect(session.getQueuedMessages()).toMatchObject({
				steering: [scheduled.text],
				followUp: [],
			});

			parked.release();
			await running;
			await session.waitForRunEnd();
			expect(
				sessionManager
					.getEntriesView()
					.filter(entry => entry.type === "message" && entry.scheduledPromptId === scheduled.id),
			).toHaveLength(1);
			expect(session.messages.filter(message => message.role === "user")).toHaveLength(2);
		} finally {
			parked.release();
			session.scheduledPrompts.stop();
		}
	});

	it.each([
		["kept", false],
		["taken back", true],
	] as const)("does not redispatch a scheduled prompt %s during an IRC wake", async (_, withdraw) => {
		const time = manualClock();
		const parked = parkResponse("interrupted task");
		const wake = parkResponse("peer reply");
		const { session } = createTestSession({
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond, wake.respond],
		});
		onDispose(() => {
			parked.release();
			wake.release();
		});
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			const scheduled = await queueDueSchedule(session, time, "parked scheduled delivery");
			const queued = session.agent.peekFollowUpQueue().at(-1)!;
			expect(
				await session.deliverIrcMessage({ id: "wake", from: "peer", to: "me", body: "ping", ts: Date.now() }),
			).toBe("injected");
			const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			parked.release();
			await Promise.all([running, aborting, wake.entered]);
			expect(session.heldQueuedMessages.has(queued)).toBe(true);
			if (withdraw) expect(session.withdrawQueuedMessage(queued)).toBe(true);

			await time.advance(BUSY_RETRY_MS);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			wake.release();
			await session.waitForRunEnd();
			expect(session.agent.peekFollowUpQueue().at(-1)).toBe(withdraw ? undefined : queued);
			expect(session.getQueuedMessages().followUp).toEqual(withdraw ? [] : [scheduled.text]);
			expect(session.scheduledPrompts.prompts.map(prompt => prompt.id)).toEqual(withdraw ? [] : [scheduled.id]);
		} finally {
			parked.release();
			wake.release();
			session.scheduledPrompts.stop();
		}
	});

	it("hands a queued schedule back on Esc only once and durably retires just that schedule", async () => {
		const time = manualClock();
		const parked = parkResponse("interrupted task");
		const { session, sessionManager, mock } = createTestSession({
			sessionManager: "persisted",
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond],
		});
		onDispose(parked.release);
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			const text = "return to draft";
			const later = session.scheduledPrompts.add(text, time.clock.now() + HOUR);
			const restored: string[][] = [];
			// The user message must own its schedule when first announced,
			// even if a queue listener immediately takes it back on Esc.
			await queueDueSchedule(session, time, text, () => {
				const queue = session.clearQueue({ forInterrupt: true });
				restored.push(queue.followUp.map(message => message.text));
			});
			const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			parked.release();
			await Promise.all([running, aborting]);
			expect(restored).toEqual([[text]]);
			expect(session.clearQueue({ forInterrupt: true })).toEqual({ steering: [], followUp: [] });

			await time.advance(BUSY_RETRY_MS);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			expect(session.scheduledPrompts.prompts.map(prompt => prompt.id)).toEqual([later.id]);

			const reopened = createTestSession({
				sessionManager: await SessionManager.open(sessionManager.getSessionFile()!),
			});
			expect(reopened.session.scheduledPrompts.prompts.map(prompt => prompt.id)).toEqual([later.id]);
		} finally {
			parked.release();
			session.scheduledPrompts.stop();
		}
	});

	it.each([
		[
			"text",
			(session: AgentSession, text: string) => expect(session.takeQueuedMessage(text, "followUp")?.text).toBe(text),
		],
		[
			"identity",
			(session: AgentSession) =>
				expect(session.withdrawQueuedMessage(session.agent.peekFollowUpQueue().at(-1)!)).toBe(true),
		],
		[
			"clearQueue",
			(session: AgentSession, text: string) =>
				expect(session.clearQueue().followUp.map(message => message.text)).toEqual([text]),
		],
	] as const)("retires a queued schedule taken back by %s", async (_, withdraw) => {
		const time = manualClock();
		const parked = parkResponse("interrupted task");
		const { session, mock } = createTestSession({
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond],
		});
		onDispose(parked.release);
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			const text = "take me back";
			const scheduled = await queueDueSchedule(session, time, text);
			expect(session.scheduledPrompts.prompts.map(prompt => prompt.id)).toEqual([scheduled.id]);

			withdraw(session, text);
			expect(session.scheduledPrompts.prompts).toEqual([]);

			parked.release();
			await running;
			await session.waitForRunEnd();
			await time.advance(BUSY_RETRY_MS);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(mock.calls).toHaveLength(1);
		} finally {
			parked.release();
			session.scheduledPrompts.stop();
		}
	});

	it("keeps a due prompt across reopen when the previous run never admitted it", async () => {
		const time = manualClock();
		const parked = parkResponse("interrupted answer");
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			config: { scheduledPromptClock: time.clock },
			responses: [parked.respond],
		});
		onDispose(parked.release);
		const file = sessionManager.getSessionFile()!;
		const running = session.prompt("previous task");
		try {
			await parked.entered;
			await queueDueSchedule(session, time, "survive the exit");
			session.scheduledPrompts.stop();
			const aborting = session.abort({ deliverQueuedMessages: false });
			parked.release();
			await Promise.all([running, aborting]);
			await session.dispose();
		} finally {
			parked.release();
			session.scheduledPrompts.stop();
		}

		const reopened = createTestSession({
			sessionManager: await SessionManager.open(file),
			config: { scheduledPromptClock: time.clock },
			responses: [{ content: ["scheduled answer"] }],
		});
		expect(reopened.session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["survive the exit"]);
		const admitted = Promise.withResolvers<void>();
		const unsubscribe = reopened.session.scheduledPrompts.subscribe(() => {
			if (reopened.session.scheduledPrompts.prompts.length === 0) admitted.resolve();
		});
		try {
			reopened.session.scheduledPrompts.start();
			await time.advance(0, reopened.session);
			await reopened.session.waitForRunEnd();
			expect(reopened.mock.calls).toHaveLength(1);
			expect(JSON.stringify(reopened.mock.calls[0]?.context.messages)).toContain("survive the exit");
			await admitted.promise;
		} finally {
			unsubscribe();
			reopened.session.scheduledPrompts.stop();
		}
	});

	it("reconciles a durable user message even when the removal snapshot was not written", async () => {
		const first = createTestSession({ sessionManager: "persisted" });
		const dueAt = Date.now() + HOUR;
		const completed = first.session.scheduledPrompts.add("already delivered", dueAt);
		first.sessionManager.appendMessage(
			{ role: "user", content: completed.text, timestamp: Date.now() },
			completed.id,
		);
		await first.sessionManager.flush();
		first.session.scheduledPrompts.add("still pending", dueAt);
		await first.sessionManager.flush();
		const file = first.sessionManager.getSessionFile()!;
		await first.session.dispose();
		const second = createTestSession({ sessionManager: await SessionManager.open(file) });
		expect(second.session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["still pending"]);
	});
});
