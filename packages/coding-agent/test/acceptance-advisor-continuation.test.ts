import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const GAP = 10 * 60_000;
const AUTHORIZATION = "<acceptance-authorization>";
const GAP_NOTE = "The requested rollback check is missing; run it before handing off.";
const SILENT: MockResponse = { content: [], stopReason: "stop" };
const HANDOFF: MockResponse = { content: ["The changes are ready for handoff."] };

function advise(note = GAP_NOTE): MockResponse {
	return { content: [{ type: "toolCall", name: "advise", arguments: { note, severity: "concern" } }] };
}

describe("built-in acceptance advisor continuation", () => {
	let h: ModeHarness;
	let registry: AgentRegistry;
	let primary: ReturnType<typeof createMockModel>;
	let acceptance: ReturnType<typeof createMockModel>;
	let ordinary: ReturnType<typeof createMockModel>;
	let verdict: MockHandler;
	let readEvidence: string | undefined;
	let releases: Array<() => void>;
	let jobs: AsyncJobManager;

	function hold<T>(result: T) {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const release = () => gate.resolve();
		releases.push(release);
		return {
			started: started.promise,
			release,
			respond: async () => {
				started.resolve();
				await gate.promise;
				return result;
			},
		};
	}

	beforeEach(async () => {
		releases = [];
		AsyncJobManager.resetForTests();
		jobs = new AsyncJobManager({});
		readEvidence = undefined;
		registry = new AgentRegistry();
		primary = createMockModel({ handler: HANDOFF });
		ordinary = createMockModel({ handler: SILENT });
		verdict = SILENT;
		acceptance = createMockModel({
			handler: (context, options) => {
				// An advise call's tool result is part of the same review, not a new verdict.
				if (context.messages.at(-1)?.role === "toolResult") return SILENT;
				return typeof verdict === "function" ? verdict(context, options) : verdict;
			},
		});
		const read: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read test evidence",
			parameters: type({}),
			execute: async () => ({ content: readEvidence ? [{ type: "text", text: readEvidence }] : [] }),
		};
		const settings = Settings.isolated({
			"advisor.syncBacklog": "off",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		h = await createModeHarness({
			eventBus: true,
			sessionManager: dir => SessionManager.inMemory(dir),
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { convertToLlm, streamFn: primary.stream, getApiKey: () => "test-key" },
			session: () => ({
				settings,
				agentId: "Main",
				agentRegistry: registry,
				toolRegistry: new Map([["read", read]]),
				asyncJobManager: jobs,
				builtInToolNames: ["read"],
				createVibeTools: () => [],
				advisorStreamFn: (model, context, options) =>
					(context.systemPrompt?.join("\n").includes("acceptance and scope advisor")
						? acceptance
						: ordinary
					).stream(model, context, options),
			}),
		});
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.session.setAdvisorEnabled(true)).toBe(true);
	});

	afterEach(async () => {
		for (const release of releases) release();
		try {
			await h?.dispose();
		} finally {
			VibeSessionRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
			vi.restoreAllMocks();
		}
	});

	async function settle(): Promise<void> {
		// A reminder may start another primary run, whose own closing review can still be in flight.
		for (let pass = 0; pass < 2; pass++) {
			await h.session.waitForRunEnd();
			expect(await h.session.waitForAdvisorCatchup(1_000)).toBe(true);
		}
	}

	async function prompt(text: string): Promise<void> {
		await h.session.prompt(text);
		await settle();
	}

	function clock() {
		let now = Date.now();
		const schedule = globalThis.setTimeout;
		const cancel = globalThis.clearTimeout;
		const reminders = new Map<Timer, { at: number; fire: () => void }>();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		// Control only the reminder timer; model streams and session teardown use real timers.
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((fire: () => void, delay?: number, ...args: unknown[]) => {
			const timer = schedule(fire, delay, ...args);
			if (delay === GAP) reminders.set(timer, { at: now + GAP, fire });
			return timer;
		}) as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: number | Timer) => {
			if (typeof timer === "object") reminders.delete(timer);
			cancel(timer);
		}) as typeof clearTimeout);
		return async (ms: number) => {
			now += ms;
			for (const [timer, reminder] of reminders) {
				if (reminder.at > now) continue;
				reminders.delete(timer);
				cancel(timer);
				reminder.fire();
			}
			await Bun.sleep(0);
		};
	}

	const cards = () =>
		h.session.sessionManager
			.getEntries()
			.flatMap(entry => (entry.type === "custom_message" && entry.customType === "advisor" ? [entry.content] : []));
	const lastRequest = () => JSON.stringify(primary.calls.at(-1)?.context);

	it.each([
		{ command: "vibe", workModeId: undefined, reviews: true },
		{ command: "team", workModeId: "team", reviews: true },
		{ command: "requirements", workModeId: "requirements", reviews: false },
	] as const)(
		"fork regression: /$command keeps primary reasoning out of its active advisors",
		async ({ workModeId, reviews }) => {
			await h.mode.handleVibeModeCommand(undefined, undefined, workModeId);
			verdict = advise();

			const reasoning = "Private primary reasoning marker.";
			primary.push({ content: [{ type: "thinking", thinking: reasoning }, ...HANDOFF.content!] });
			const request = "Implement rollback and verify it before handing off.";
			await prompt(request);
			expect(h.session.messages).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					content: expect.arrayContaining([expect.objectContaining({ type: "thinking", thinking: reasoning })]),
				}),
			);

			expect(ordinary.calls.length).toBeGreaterThan(0);
			for (const advisor of [ordinary, ...(reviews ? [acceptance] : [])]) {
				const messages = JSON.stringify(advisor.calls.map(call => call.context.messages));
				expect(messages).toContain(request);
				expect(messages).not.toContain(reasoning);
			}
			if (reviews) {
				expect(cards()).toEqual([expect.stringContaining(GAP_NOTE)]);
				expect(primary.calls).toHaveLength(2);
				expect(lastRequest()).toContain(GAP_NOTE);
				expect(lastRequest()).toContain(AUTHORIZATION);
			} else {
				expect(acceptance.calls).toHaveLength(0);
				expect(cards()).toHaveLength(0);
				expect(primary.calls).toHaveLength(1);
				expect(lastRequest()).not.toContain(AUTHORIZATION);
			}
		},
	);

	it("reviews captured tool evidence only once the full Vibe run stops waiting", async () => {
		await prompt("Give me an ordinary handoff outside Vibe.");
		expect(ordinary.calls.length).toBeGreaterThan(0);
		expect(acceptance.calls).toHaveLength(0);
		expect(lastRequest()).not.toContain(AUTHORIZATION);

		await h.mode.handleVibeModeCommand();
		const end = hold(HANDOFF);
		const evidence = "rollback exit code 0, receipt A7-LIVE";
		vi.spyOn(
			h.session.agent.state.tools.find(tool => tool.name === "read")!,
			"execute",
		).mockResolvedValue({
			content: [{ type: "text", text: evidence }],
		});
		primary.push({ content: [{ type: "toolCall", name: "read", arguments: {} }] });
		primary.push(end.respond);
		// Model a still-running child whose status changes without sending a wake message.
		const child = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
		registry.register({ id: "Child", displayName: "Child", kind: "sub", parentId: "Main", session: child });
		const run = h.session.prompt("Check rollback and hand off, including the receipt.");
		await end.started;
		expect(acceptance.calls).toHaveLength(0);
		end.release();
		await run;
		await h.session.waitForIdle();
		expect(h.session.wakeSources?.agents).toEqual(["Child"]);
		expect(acceptance.calls).toHaveLength(0);

		registry.setStatus("Child", "idle");
		await settle();
		expect(acceptance.calls).toHaveLength(1);
		const reviewed = JSON.stringify(acceptance.calls[0]!.context.messages);
		expect(reviewed).toContain("including the receipt");
		expect(reviewed).toContain(evidence);
		expect(cards()).toHaveLength(0);
	});

	it("waits for an unwakeable descendant job tree before reviewing, then rechecks on settle", async () => {
		await h.mode.handleVibeModeCommand();
		const end = hold(HANDOFF);
		primary.push(end.respond);
		const child = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
		registry.register({ id: "Child", displayName: "Child", kind: "sub", parentId: "Main", session: child });
		AgentRegistry.installGlobal(registry);
		registry.setStatus("Child", "idle");
		const jobWork = Promise.withResolvers<void>();
		jobs.register(
			"bash",
			"child cleanup",
			async () => {
				await jobWork.promise;
				return "cleanup done";
			},
			{ ownerId: "Child", agentId: "Child", foreground: true },
		);
		const run = h.session.prompt("Check rollback and hand off.");
		await end.started;
		end.release();
		await run;
		await h.session.waitForIdle();
		expect(h.session.wakeSources?.agents).toBeUndefined();
		expect(h.session.hasUnsettledAsyncJobTree()).toBe(true);
		expect(acceptance.calls).toHaveLength(0);

		jobWork.resolve();
		await jobs.waitForAll();
		await settle();
		expect(h.session.hasUnsettledAsyncJobTree()).toBe(false);
		expect(acceptance.calls).toHaveLength(1);
		expect(JSON.stringify(acceptance.calls[0]?.context.messages)).toContain("Check rollback and hand off.");
	});

	it("does not review or wake a user-interrupted Vibe run", async () => {
		await h.mode.handleVibeModeCommand();
		const answer = hold(HANDOFF);
		primary.push(answer.respond);
		verdict = advise();
		const running = h.session.prompt("Implement and verify rollback.");
		await answer.started;
		const interrupted = h.session.abort({ reason: USER_INTERRUPT_LABEL });
		answer.release();
		await interrupted;
		await running;
		await settle();
		expect(acceptance.calls).toHaveLength(0);
		expect(primary.calls).toHaveLength(1);
		expect(cards()).toHaveLength(0);
	});

	it("reviews the active objective and evidence when enabled mid-run, without replaying old tasks", async () => {
		await prompt("Unrelated completed request Z2-OLD.");
		const end = hold(HANDOFF);
		const evidence = "rollback completed with receipt Z7-LIVE";
		readEvidence = evidence;
		await h.session.setActiveToolsByName(["read"]);
		primary.push({ content: [{ type: "toolCall", name: "read", arguments: {} }] });
		primary.push(end.respond);
		const run = h.session.prompt("Inspect rollback for request Z7-CURRENT.");
		await end.started;
		await h.mode.handleVibeModeCommand();
		end.release();
		await run;
		await settle();

		const reviewed = JSON.stringify(acceptance.calls[0]?.context.messages);
		expect(reviewed).toContain("Z7-CURRENT");
		expect(reviewed).toContain(evidence);
		expect(reviewed).not.toContain("Z2-OLD");
	});

	it("retries an inconclusive review without treating it as advice", async () => {
		await h.mode.handleVibeModeCommand();
		const advance = clock();
		verdict = { content: ["I cannot determine the acceptance outcome."] };
		await prompt("Implement and verify rollback.");
		expect(cards()).toHaveLength(0);
		expect(primary.calls).toHaveLength(1);

		verdict = advise();
		await advance(GAP);
		await settle();
		expect(cards()).toEqual([expect.stringContaining(GAP_NOTE)]);
		expect(primary.calls).toHaveLength(2);
	});

	it("delivers immediately, retries the identical gap after ten minutes from delivery, then stops on silence", async () => {
		await h.mode.handleVibeModeCommand();
		const advance = clock();
		const continuation = hold(HANDOFF);
		primary.push(HANDOFF);
		primary.push(continuation.respond);
		verdict = advise();
		await h.session.prompt("Implement and verify rollback.");
		await continuation.started;
		expect(JSON.stringify(primary.calls[0]?.context)).toContain(AUTHORIZATION);
		expect(lastRequest()).toContain(GAP_NOTE);
		expect(lastRequest()).toContain(AUTHORIZATION);
		await advance(8 * 60_000);
		continuation.release();
		await settle();
		expect(cards()).toHaveLength(1);
		expect(JSON.stringify(h.session.sessionManager.getEntries())).not.toContain(AUTHORIZATION);

		await advance(2 * 60_000 - 1);
		expect(primary.calls).toHaveLength(2);
		await advance(1);
		await settle();
		expect(primary.calls).toHaveLength(3);
		expect(cards()).toEqual([expect.stringContaining(GAP_NOTE), expect.stringContaining(GAP_NOTE)]);
		expect(lastRequest()).toContain(AUTHORIZATION);

		verdict = SILENT;
		const beforeSilentReview = acceptance.calls.length;
		await advance(GAP);
		await settle();
		expect(acceptance.calls.length).toBeGreaterThan(beforeSilentReview);
		expect(primary.calls).toHaveLength(3);
		const afterSilentReview = acceptance.calls.length;
		await advance(GAP);
		await settle();
		expect(acceptance.calls).toHaveLength(afterSilentReview);
	});

	it("skips an expired deadline during a busy run and honors its fresh closing verdict", async () => {
		await h.mode.handleVibeModeCommand();
		const advance = clock();
		const continuation = hold(HANDOFF);
		primary.push(HANDOFF);
		primary.push(continuation.respond);
		verdict = advise();
		await h.session.prompt("Implement and verify rollback.");
		await continuation.started;
		const beforeDeadline = acceptance.calls.length;
		await advance(GAP);
		expect(acceptance.calls).toHaveLength(beforeDeadline);
		expect(primary.calls).toHaveLength(2);

		verdict = SILENT;
		continuation.release();
		await settle();
		expect(acceptance.calls.length).toBeGreaterThan(beforeDeadline);
		expect(cards()).toHaveLength(1);
		expect(primary.calls).toHaveLength(2);
	});

	it("discards a late review after a new user task and starts its new cooldown only on delivery", async () => {
		await h.mode.handleVibeModeCommand();
		const stale = hold(advise("Obsolete rollback review"));
		verdict = stale.respond;
		await h.session.prompt("First task: implement rollback.");
		await stale.started;
		const fresh = "The requested restore test is missing; run it now.";
		verdict = advise(fresh);
		await h.session.prompt("New task: implement restore and test it.");
		await h.session.waitForRunEnd();
		stale.release();
		await settle();

		expect(cards()).toEqual([expect.stringContaining(fresh)]);
		expect(primary.calls).toHaveLength(3);
		expect(lastRequest()).not.toContain("Obsolete rollback review");
		expect(lastRequest()).toContain(fresh);
	});

	it.each(["Vibe exit", "Team exit", "Advisor off", "custom roster"] as const)(
		"cancels an in-flight timed review on %s and does not replay authorization",
		async change => {
			const workModeId = change === "Team exit" ? "team" : undefined;
			await h.mode.handleVibeModeCommand(undefined, undefined, workModeId);
			const advance = clock();
			verdict = advise();
			await prompt("Implement and verify rollback.");
			expect(cards()).toHaveLength(1);
			const stale = hold(advise("Do not deliver this late review"));
			verdict = stale.respond;
			await advance(GAP);
			await stale.started;
			switch (change) {
				case "Vibe exit":
				case "Team exit":
					await h.mode.handleVibeModeCommand(undefined, undefined, workModeId);
					break;
				case "Advisor off":
					h.session.setAdvisorEnabled(false);
					break;
				case "custom roster":
					expect(h.session.applyAdvisorConfigs([{ name: "Acceptance" }], undefined)).toBe(1);
					break;
			}
			stale.release();
			await settle();
			expect(cards()).toHaveLength(1);
			expect(primary.calls).toHaveLength(2);

			const previousReviews = acceptance.calls.length;
			const previousOrdinary = ordinary.calls.length;
			await prompt("Start a different task.");
			await advance(GAP);
			await settle();
			expect(acceptance.calls).toHaveLength(previousReviews);
			if (change === "Advisor off") expect(ordinary.calls).toHaveLength(previousOrdinary);
			else expect(ordinary.calls.length).toBeGreaterThan(previousOrdinary);
			expect(primary.calls).toHaveLength(3);
			expect(lastRequest()).toContain(GAP_NOTE);
			expect(lastRequest()).not.toContain(AUTHORIZATION);
		},
	);
});
