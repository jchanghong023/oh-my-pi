import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionContext,
	ExtensionFactory,
	ModeChangedEvent,
	SessionModeResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskGoalReview from "@oh-my-pi/pi-coding-agent/session/task-goal-review";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function refusal(result: SessionModeResult): string {
	if (result.ok) throw new Error("Expected the transition to be refused");
	return result.code;
}

function changed(result: SessionModeResult): boolean {
	if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
	return result.changed;
}

describe("ctx.sessionModes in the interactive TUI", () => {
	let registry: ModelRegistry;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(() => {
		initTheme();
		registry = new ModelRegistry(createInMemoryAuthStorage());
		registry.authStorage.keys.setRuntime("openai", "test-key");
	});
	beforeEach(() => {
		resetSettingsForTest();
		// init() starts a ProcessTerminal; keep it off the real terminal.
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
	});
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		// Settings.init() binds a global singleton to this case's (now deleted) temp cwd.
		resetSettingsForTest();
	});
	afterAll(() => registry.authStorage.close());

	async function createSession(
		extension: ExtensionFactory,
		settings: Record<string, unknown> = {},
		options: Pick<CreateAgentSessionOptions, "hasUI" | "restrictToolNames"> = {},
	) {
		const dir = TempDir.createSync("omp-session-modes-");
		cleanups.push(() => dir.removeSync());
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({
				"plan.enabled": true,
				"goal.enabled": true,
				"goal.continuationModes": [],
				"compaction.enabled": false,
				...settings,
			}),
			...bareSessionOptions(),
			...options,
			extensions: [extension],
			rules: [],
			cacheWarming: "off",
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		cleanups.push(() => session.dispose());
		const provider = createMockModel({ handler: () => ({ content: ["done"] }) });
		session.agent.streamFn = provider.stream;
		return { session, provider };
	}

	/** A real TUI over a loaded extension that records `mode_changed` and keeps a context. */
	async function tui(
		extra?: ExtensionFactory,
		settings?: Record<string, unknown>,
		beforeInit?: (session: AgentSession) => void,
		options?: Pick<CreateAgentSessionOptions, "hasUI" | "restrictToolNames">,
	) {
		const events: ModeChangedEvent[] = [];
		let ctx: ExtensionContext | undefined;
		const { session, provider } = await createSession(
			pi => {
				// First, so the case's own handlers observe state at emit time.
				extra?.(pi);
				pi.on("session_start", (_event, context) => {
					ctx = context;
				});
				pi.on("mode_changed", event => {
					events.push(event);
				});
			},
			settings,
			options,
		);
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		cleanups.push(() => mode.stop());
		beforeInit?.(session);
		await mode.init();
		const modes = ctx?.sessionModes;
		if (!modes) throw new Error("TUI context must expose sessionModes");
		return { session, provider, mode, modes, events };
	}

	function command(name: string, mode: "plan" | "loop"): ExtensionFactory {
		return pi =>
			pi.registerCommand(name, {
				description: `Enter ${mode} and submit an extension prompt`,
				handler: async (args, ctx) => {
					const entered = await ctx.sessionModes!.set(
						mode === "loop" ? { mode, action: "enter", prompt: args } : { mode, action: "enter" },
					);
					if (!entered.ok) throw new Error(entered.message);
					pi.sendUserMessage(args);
				},
			});
	}

	async function observeGoal(onInactive?: () => void) {
		const seen: Array<[string, boolean]> = [];
		const live: { session?: AgentSession } = {};
		const host = await tui(pi => {
			pi.on("mode_changed", event => {
				const status = event.state.goal.status;
				seen.push([status, live.session!.getEnabledToolNames().includes("goal")]);
				if (status === "inactive") onInactive?.();
			});
		});
		live.session = host.session;
		return { ...host, seen };
	}

	it("a /mission command enters plan, sends its own prompt, and exits without approving or deleting the draft", async () => {
		let planActiveDuringTurn: boolean | undefined;
		const { session, provider, modes, events } = await tui(command("mission", "plan"));
		const turnEnded = Promise.withResolvers<void>();
		provider.fallback = () => {
			planActiveDuringTurn = session.getPlanModeState()?.enabled === true;
			return { content: ["planned"] };
		};
		session.subscribe(event => {
			if (event.type === "agent_end") turnEnded.resolve();
		});
		const tools = session.getEnabledToolNames();

		// The extension's own message is a separate turn queued behind the command.
		await session.prompt("/mission chart the repository");
		await turnEnded.promise;
		await session.waitForIdle();
		expect(planActiveDuringTurn).toBe(true);
		expect(provider.calls).toHaveLength(1);
		const draft = modes.getState().plan.planFilePath!;
		const draftPath = resolveLocalUrlToPath(draft, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(draftPath, "# Mission\nKeep me.\n");

		expect(changed(await modes.set({ mode: "plan", action: "exit" }))).toBe(true);
		expect(modes.getState().plan).toEqual({ status: "inactive" });
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(await Bun.file(draftPath).text()).toBe("# Mission\nKeep me.\n");
		expect(provider.calls).toHaveLength(1);
		expect(events.map(event => [event.previous.plan.status, event.state.plan.status])).toEqual([
			["inactive", "active"],
			["active", "inactive"],
		]);
	});

	it("keeps the slash commands' conflicts, reports repeats as unchanged, and emits nothing for them", async () => {
		const { session, modes, events } = await tui();
		const tools = session.getEnabledToolNames();
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(true);
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(false);
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("conflict");
		expect(refusal(await modes.set({ mode: "precise", action: "enter" }))).toBe("conflict");
		expect(refusal(await modes.set({ mode: "goal", action: "enter", objective: "ship" }))).toBe("conflict");
		expect(events).toHaveLength(1);
		expect(changed(await modes.set({ mode: "vibe", action: "exit" }))).toBe(true);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "vibe", action: "exit" }))).toBe(false);
		expect(events).toHaveLength(2);
	});

	it("toggles precise mode exclusively against plan, vibe, and goal, and restores on session resume", async () => {
		const seen: Array<[string, string]> = [];
		const exited = Promise.withResolvers<void>();
		const { session, modes } = await tui(pi => {
			pi.on("mode_changed", event => {
				seen.push([event.previous.precise.status, event.state.precise.status]);
				if (event.previous.precise.status === "active" && event.state.precise.status === "inactive") {
					exited.resolve();
				}
			});
		});

		expect(changed(await modes.set({ mode: "precise", action: "enter" }))).toBe(true);
		expect(session.getPreciseModeState()).toEqual({ enabled: true });
		expect(changed(await modes.set({ mode: "precise", action: "enter" }))).toBe(false);
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("conflict");
		expect(refusal(await modes.set({ mode: "vibe", action: "enter" }))).toBe("conflict");
		expect(refusal(await modes.set({ mode: "goal", action: "enter", objective: "ship" }))).toBe("conflict");

		expect(changed(await modes.set({ mode: "precise", action: "exit" }))).toBe(true);
		expect(session.getPreciseModeState()).toBeUndefined();
		expect(changed(await modes.set({ mode: "precise", action: "exit" }))).toBe(false);
		await exited.promise;
		expect(seen).toEqual([
			["inactive", "active"],
			["active", "inactive"],
		]);

		// Session with journaled precise mode restores it at InteractiveMode.init()
		const restored = await tui(undefined, undefined, s => {
			s.sessionManager.appendModeChange("precise");
		});
		expect(restored.modes.getState().precise).toEqual({ status: "active" });
		expect(restored.session.getPreciseModeState()).toEqual({ enabled: true });
	});

	it.each(["vibe", "precise", "goal"] as const)("unblocks /%s after a single /plan exit", async target => {
		const { mode, modes } = await tui();
		// Use the slash path so the test covers both the mode transition and the slash command's guard.
		const enter = () =>
			target === "vibe"
				? mode.handleVibeModeCommand()
				: target === "precise"
					? mode.handlePreciseModeCommand()
					: mode.handleGoalModeCommand("set Ship the release");

		await mode.handlePlanModeCommand();
		await enter();
		expect(modes.getState()[target].status).toBe("inactive");

		await mode.handlePlanModeCommand();
		await enter();

		expect(modes.getState().plan.status).toBe("inactive");
		expect(modes.getState()[target].status).toBe("active");
	});

	it("refuses a transition during a turn without touching it, then applies once idle", async () => {
		const { session, provider, modes } = await tui();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		provider.fallback = async () => {
			started.resolve();
			await release.promise;
			return { content: ["released"] };
		};
		const tools = session.getEnabledToolNames();
		const turn = session.prompt("hold");
		await started.promise;
		try {
			expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("busy");
			expect(session.isStreaming).toBe(true);
			expect(session.getEnabledToolNames()).toEqual(tools);
			expect(modes.getState().plan.status).toBe("inactive");
		} finally {
			release.resolve();
			await turn;
		}
		expect(changed(await modes.set({ mode: "plan", action: "enter" }))).toBe(true);
	});

	it("runs the goal lifecycle with a budget, submits no prompt, and restores tools on drop", async () => {
		const { session, provider, modes } = await tui();
		const tools = session.getEnabledToolNames();
		expect(
			changed(await modes.set({ mode: "goal", action: "enter", objective: "Ship beta", tokenBudget: 5000 })),
		).toBe(true);
		expect(modes.getState().goal).toEqual({ status: "active", objective: "Ship beta", tokenBudget: 5000 });
		expect(session.getEnabledToolNames()).toContain("goal");
		expect(refusal(await modes.set({ mode: "goal", action: "enter", objective: "Something else" }))).toBe(
			"invalid_request",
		);
		expect(changed(await modes.set({ mode: "goal", action: "pause" }))).toBe(true);
		expect(modes.getState().goal.status).toBe("paused");
		// Pausing leaves goal mode: the goal tool goes away until resume.
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "goal", action: "resume" }))).toBe(true);
		expect(changed(await modes.set({ mode: "goal", action: "drop" }))).toBe(true);
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(provider.calls).toEqual([]);
	});

	it("rolls back a goal whose tool fails to activate, so a later entry succeeds", async () => {
		const { session, modes } = await tui();
		const tools = session.getEnabledToolNames();
		vi.spyOn(session, "setActiveToolsByName").mockRejectedValueOnce(new Error("tool activation failed"));
		await expect(modes.set({ mode: "goal", action: "enter", objective: "Doomed" })).rejects.toThrow(
			"tool activation failed",
		);
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(session.getGoalModeState()?.goal.status ?? "dropped").toBe("dropped");
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "goal", action: "enter", objective: "Retry" }))).toBe(true);
		expect(modes.getState().goal).toMatchObject({ status: "active", objective: "Retry" });
	});

	it("reports native /goal transitions only after the goal tool has been toggled", async () => {
		const { mode, seen } = await observeGoal();
		await mode.handleGoalModeCommand("set Ship gamma");
		await mode.handleGoalModeCommand("pause");
		expect(seen).toEqual([
			["active", true],
			["paused", false],
		]);
	});

	it("lets a mode_changed handler act on modes restored at startup", async () => {
		const settled = Promise.withResolvers<string>();
		await tui(
			pi => {
				pi.on("mode_changed", async (event, ctx) => {
					if (event.state.plan.status !== "active") return;
					const result = await ctx.sessionModes!.set({ mode: "plan", action: "exit" });
					settled.resolve(result.ok ? "ok" : result.code);
				});
			},
			undefined,
			session => session.sessionManager.appendModeChange("plan"),
		);
		expect(await settled.promise).toBe("ok");
	});

	it("hides the main session's controls from contexts serving an advisor", async () => {
		const { session } = await tui();
		const runner = session.extensionRunner!;
		const advisor = { kind: "sub" as const, id: "advisor", name: "advisor", depth: 0 };
		expect(runner.createContext(undefined, undefined, advisor).sessionModes).toBeUndefined();
		expect(runner.createContext().sessionModes).toBeDefined();
	});

	it("refuses transitions from session_start until saved modes are restored", async () => {
		const codes: string[] = [];
		const { modes } = await tui(pi => {
			pi.on("session_start", async (_event, ctx) => {
				const result = await ctx.sessionModes!.set({ mode: "plan", action: "enter" });
				codes.push(result.ok ? "ok" : result.code);
			});
		});
		expect(codes).toEqual(["busy"]);
		expect(changed(await modes.set({ mode: "plan", action: "enter" }))).toBe(true);
	});

	it("reports automatic goal completion only once the goal tool is gone", async () => {
		const completed = Promise.withResolvers<void>();
		const { session, provider, modes, seen } = await observeGoal(completed.resolve);
		let calls = 0;
		provider.fallback = () =>
			calls++ === 0
				? { content: [{ type: "toolCall", name: "goal", arguments: { op: "complete" } }] }
				: { content: ["done"] };
		changed(await modes.set({ mode: "goal", action: "enter", objective: "Finish quickly" }));
		await session.prompt("finish");
		// Teardown runs from agent_end, after the turn settles.
		await completed.promise;
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(seen).toEqual([
			["active", true],
			["inactive", false],
		]);
	});

	it("does not report goal accounting as a mode change", async () => {
		const { session, provider, modes, events } = await tui();
		provider.fallback = () => ({ content: ["progress"], usage: { input: 1200, output: 300 } });
		changed(await modes.set({ mode: "goal", action: "enter", objective: "Count tokens" }));
		const reported = events.length;
		await session.prompt("work on it");
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal.tokensUsed).toBeGreaterThan(0);
		expect(events).toHaveLength(reported);
	});

	it("reports slash-command changes to late readers and lets handlers chain transitions", async () => {
		const { mode, modes, events } = await tui(pi => {
			pi.on("mode_changed", async (event, ctx) => {
				if (event.state.loop.status !== "active") return;
				await ctx.sessionModes!.set({ mode: "loop", action: "exit" });
			});
		});
		await mode.handleLoopCommand("3");
		await Bun.sleep(0);
		// The chaining handler runs first, so the recorder may see the nested exit before the entry.
		expect(events.map(event => `${event.previous.loop.status}->${event.state.loop.status}`).sort()).toEqual([
			"active->inactive",
			"inactive->active",
		]);
		expect(modes.getState().loop.status).toBe("inactive");
		await mode.handlePlanModeCommand();
		await Bun.sleep(0);
		expect(modes.getState().plan.status).toBe("active");
		expect(
			events.some(event => event.previous.plan.status === "inactive" && event.state.plan.status === "active"),
		).toBe(true);
	});

	it("refuses a nested call from the transition's own goal_updated handler instead of deadlocking", async () => {
		const nested: string[] = [];
		const { modes } = await tui(pi => {
			pi.on("goal_updated", async (_event, ctx) => {
				nested.push(refusal(await ctx.sessionModes!.set({ mode: "goal", action: "drop" })));
			});
		});
		changed(await modes.set({ mode: "goal", action: "enter", objective: "No deadlock" }));
		expect(nested[0]).toBe("busy");
		expect(modes.getState().goal.status).toBe("active");
	});

	it("rejects malformed requests and honors settings gates", async () => {
		const { modes } = await tui(undefined, { "plan.enabled": false });
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("disabled");
		for (const request of [
			{ mode: "goal", action: "enter", objective: " " },
			{ mode: "goal", action: "enter", objective: "x", tokenBudget: 0 },
			{ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 1.5 } },
			// Cannot be decremented, so the loop would never end.
			{ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 1e20 } },
			{ mode: "loop", action: "enter", condition: { command: "", until: true } },
			{ mode: "loop", action: "enter", prompt: "  " },
			{ mode: "goal", action: "resume" },
			{ mode: "turbo", action: "enter" },
		]) {
			expect(refusal(await modes.set(request as Parameters<typeof modes.set>[0]))).toBe("invalid_request");
		}
		expect(modes.getState()).toEqual({
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			precise: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		});
	});

	it("refuses every transition when extension mode control is turned off, while state stays readable", async () => {
		const { modes } = await tui(undefined, { "extensionHandlers.modeControl": false });
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("disabled");
		expect(refusal(await modes.set({ mode: "loop", action: "exit" }))).toBe("disabled");
		expect(modes.getState().plan.status).toBe("inactive");
	});

	it("reports a session switch once it settles and refuses transitions while it runs", async () => {
		const seenMidSwitch: boolean[] = [];
		const live: { session?: AgentSession } = {};
		const { session, modes, events } = await tui(pi => {
			pi.on("mode_changed", () => {
				seenMidSwitch.push(live.session!.isSessionTransitioning);
			});
		});
		live.session = session;
		await session.prompt("hello");
		await session.waitForIdle();
		changed(await modes.set({ mode: "plan", action: "enter" }));
		const planSession = session.sessionFile!;

		// A request racing the switch is refused instead of landing in either session.
		const switching = session.newSession();
		expect(refusal(await modes.set({ mode: "vibe", action: "enter" }))).toBe("busy");
		await switching;
		await Bun.sleep(0);
		expect(modes.getState().vibe.status).toBe("inactive");

		changed(await modes.set({ mode: "plan", action: "enter" }));
		await Bun.sleep(0);
		events.length = 0;
		seenMidSwitch.length = 0;
		// Plan → plan: restore clears plan mode and re-enters it; neither step is reported.
		await session.switchSession(planSession);
		await Bun.sleep(0);
		expect(events).toEqual([]);
		expect(modes.getState().plan.status).toBe("active");

		// Plan → none: reported once, after the switch, so the handler can act on it.
		await session.newSession();
		await Bun.sleep(0);
		expect(events.map(event => [event.previous.plan.status, event.state.plan.status])).toEqual([
			["active", "inactive"],
		]);
		expect(seenMidSwitch).toEqual([false]);
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(true);
	});

	it("repeats an extension's loop prompt after the turn it sent, and resumes a paused loop", async () => {
		const { session, mode, modes } = await tui(command("grind", "loop"));
		// The TUI sits idle waiting for input while the extension's turn runs.
		const nextInput = mode.getUserInput();
		await session.prompt("/grind polish the docs");
		await session.waitForIdle();
		// The loop's next iteration resolves the pending input with the extension's prompt.
		expect(await nextInput).toMatchObject({ text: "polish the docs" });

		mode.pauseLoop();
		expect(modes.getState().loop.status).toBe("paused");
		expect(changed(await modes.set({ mode: "loop", action: "enter" }))).toBe(true);
		expect(modes.getState().loop.status).toBe("active");
		expect(
			refusal(await modes.set({ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 2 } })),
		).toBe("invalid_request");
	});

	it("is absent outside the TUI so headless extensions can detect it", async () => {
		let ctx: ExtensionContext | undefined;
		const { session } = await createSession(pi => {
			pi.on("session_start", (_event, context) => {
				ctx = context;
			});
		});
		await initializeExtensions(session, {
			mode: "print",
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		if (!ctx) throw new Error("session_start did not run");
		expect(ctx.sessionModes).toBeUndefined();
	});

	it("withdraws ask while an autopilot goal is active and restores it on every transition away", async () => {
		const { session, mode } = await tui(undefined, undefined, undefined, { hasUI: true });
		const askPresent = () => session.getActiveToolNames().includes("ask");
		/** Goal transitions reconcile tools fire-and-forget; poll until the roster (and prompt) settle. */
		async function waitUntil(predicate: () => boolean): Promise<void> {
			for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
		}
		async function expectAsk(present: boolean): Promise<void> {
			await session.waitForIdle();
			await waitUntil(() => askPresent() === present);
			expect(askPresent()).toBe(present);
		}

		expect(askPresent()).toBe(true);

		await executeBuiltinSlashCommand("/goal-autopilot Ship the release", { ctx: mode });
		await expectAsk(false);
		expect(session.getGoalModeState()?.goal.origin).toBe("goal-autopilot");

		await mode.handleGoalModeCommand("pause");
		await expectAsk(true);

		await mode.handleGoalModeCommand("resume");
		await expectAsk(false);

		await executeBuiltinSlashCommand("/goal set Ship v3", { ctx: mode });
		await expectAsk(true);
		expect(session.getGoalModeState()?.goal.origin).toBeUndefined();

		await executeBuiltinSlashCommand("/goal-autopilot set Ship v4", { ctx: mode });
		await expectAsk(false);
		expect(session.getGoalModeState()?.goal.origin).toBe("goal-autopilot");

		// Budget-limited restores ask; raising the budget back to active withdraws it again.
		session.getGoalModeState()!.goal.tokensUsed = 500;
		await mode.handleGoalModeCommand("budget 100");
		await expectAsk(true);
		expect(session.getGoalModeState()?.goal.status).toBe("budget-limited");

		await mode.handleGoalModeCommand("budget 1000");
		await expectAsk(false);
		expect(session.getGoalModeState()?.goal.status).toBe("active");

		// Reopen the same session file: a real mock turn materializes it first (the
		// session file is created lazily, at the first assistant entry), then the
		// switch reconciler (preserve-active) restores the marked goal and its awaited
		// tool reconcile must re-withdraw `ask` — cold-start construction alone sees
		// no goal, so this transition is where reopening actually re-closes `ask`.
		await session.prompt("materialize the session file");
		await session.waitForIdle();
		await session.sessionManager.flush();
		const reopenFile = session.sessionFile;
		if (!reopenFile) throw new Error("Expected a materialized session file");
		expect(await Bun.file(reopenFile).exists()).toBe(true);

		await session.switchSession(reopenFile);
		await session.waitForIdle();
		await waitUntil(() => session.getGoalModeState()?.goal.origin === "goal-autopilot");
		expect(session.getGoalModeState()).toMatchObject({
			goal: { origin: "goal-autopilot", status: "active" },
		});
		await expectAsk(false);

		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handleGoalModeCommand("drop");
		await expectAsk(true);
		expect(session.getGoalModeState()).toBeUndefined();

		// Ordinary-goal contrast for the reopen transition: same switch, `ask` stays available.
		await executeBuiltinSlashCommand("/goal Ship attended", { ctx: mode });
		await expectAsk(true);
		expect(session.getGoalModeState()?.goal.origin).toBeUndefined();
		await session.sessionManager.flush();

		await session.switchSession(reopenFile);
		await session.waitForIdle();
		await waitUntil(() => session.getGoalModeState()?.goal.status === "active");
		expect(session.getGoalModeState()).toMatchObject({
			goal: { objective: "Ship attended", status: "active" },
		});
		expect(session.getGoalModeState()?.goal.origin).toBeUndefined();
		await expectAsk(true);

		await executeBuiltinSlashCommand("/goal-autopilot set Ship the finale", { ctx: mode });
		await expectAsk(false);
		const goalTool = session.agent.state.tools.find(tool => tool.name === "goal");
		if (!goalTool) throw new Error("Expected goal tool to be active");
		await goalTool.execute("call-complete", { op: "complete" });
		await expectAsk(true);
		expect(session.getGoalModeState()?.goal.status).toBe("complete");

		await session.prompt("wrap up");
		await session.waitForIdle();
		await waitUntil(() => session.getGoalModeState() === undefined);
		expect(session.getGoalModeState()).toBeUndefined();
		expect(askPresent()).toBe(true);
	});

	it("keeps an explicitly selected ask hidden from the main model while viewing a worker", async () => {
		vi.spyOn(taskGoalReview, "reviewTaskGoal").mockResolvedValue(undefined);
		const { session, provider, mode } = await tui(undefined, {}, undefined, { hasUI: true });
		await mode.handleVibeModeCommand(undefined, undefined, "team");
		const cwd = session.sessionManager.getCwd();
		const { session: worker } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: cwd,
			model: session.model,
			modelRegistry: registry,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated({}),
			hasUI: true,
			cacheWarming: "off",
		});
		cleanups.push(() => worker.dispose());
		const workerId = "task-goal-test-worker";
		AgentRegistry.global().register({
			id: workerId,
			displayName: workerId,
			kind: "sub",
			parentId: "Main",
			session: worker,
			status: "running",
		});
		cleanups.push(() => {
			AgentRegistry.global().unregister(workerId);
		});
		await session.setActiveToolsByName([...session.getEnabledToolNames(), "ask"]);
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		provider.push(async () => {
			started.resolve();
			await resume.promise;
			return { content: [{ type: "toolCall", name: "read", arguments: { path: "nonexistent.txt" } }] };
		});

		const setting = executeBuiltinSlashCommand("/task-goal set Ship via Team", { ctx: mode });
		try {
			await started.promise;
			expect(session.taskGoalState?.phase).toBe("executing");
			await mode.focusAgentSession(workerId);
			expect(mode.viewSession).toBe(worker);
			expect(session.isRunActive).toBe(true);
			await executeBuiltinSlashCommand("/task-goal set Do not replace", { ctx: mode });
		} finally {
			resume.resolve();
			await setting;
			await mode.unfocusSession();
		}
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(2);
		for (const call of provider.calls) expect(call.context.tools?.map(tool => tool.name)).not.toContain("ask");
		expect(worker.getActiveToolNames()).toContain("ask");
		expect(session.taskGoalState?.objective).toBe("Ship via Team");
	});

	it("clearing a task goal keeps Vibe's tool selection and exiting clears the next goal", async () => {
		vi.spyOn(taskGoalReview, "reviewTaskGoal").mockImplementation(async (_session, _objective, _reply, signal) => {
			const { promise, resolve } = Promise.withResolvers<{ kind: "pass" }>();
			signal?.addEventListener("abort", () => resolve({ kind: "pass" }), { once: true });
			return await promise;
		});
		const { session, mode } = await tui(undefined, {}, undefined, { hasUI: true });
		const askPresent = () => session.getActiveToolNames().includes("ask");
		expect(askPresent()).toBe(true);
		await mode.handleVibeModeCommand();
		await executeBuiltinSlashCommand("/task-goal set First Vibe goal", { ctx: mode });
		await executeBuiltinSlashCommand("/task-goal clear", { ctx: mode });
		await session.reconcileBuiltinTools();
		expect(session.taskGoalState).toBeUndefined();
		expect(askPresent()).toBe(false);

		await executeBuiltinSlashCommand("/task-goal set Second Vibe goal", { ctx: mode });
		expect(session.taskGoalState?.objective).toBe("Second Vibe goal");
		await mode.handleVibeModeCommand();
		expect(askPresent()).toBe(true);
		await mode.handleVibeModeCommand();
		expect(session.taskGoalState).toBeUndefined();
	});

	it("masks an extension ask during autopilot and preserves the user's later disablement", async () => {
		const { session, provider, mode } = await tui(
			pi => {
				pi.registerTool({
					name: "ask",
					label: "Extension ask",
					description: "Ask through an extension",
					parameters: type({}),
					async execute() {
						return { content: [{ type: "text", text: "answered" }] };
					},
				});
			},
			{},
			undefined,
			{ hasUI: true },
		);
		const requestNames = () => provider.calls.at(-1)?.context.tools?.map(tool => tool.name);
		expect(session.getActiveToolNames()).toContain("ask");
		await executeBuiltinSlashCommand("/goal-autopilot Ship via extension", { ctx: mode });
		await session.prompt("Check the active goal.");
		expect(requestNames()).not.toContain("ask");

		await mode.handleGoalModeCommand("pause");
		await session.prompt("Check the paused goal.");
		expect(requestNames()).toContain("ask");
		await mode.handleGoalModeCommand("resume");
		await session.setActiveToolsByName(session.getEnabledToolNames().filter(name => name !== "ask"));
		await mode.handleGoalModeCommand("pause");
		await session.prompt("Check after disabling ask.");
		expect(requestNames()).not.toContain("ask");
	});

	it("does not submit a goal's objective when --no-tools refuses the mode", async () => {
		const { session, provider } = await createSession(() => {}, {}, { restrictToolNames: true });
		const term = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		cleanups.push(
			() => term.dispose(),
			() => mode.stop(),
		);
		const submitted = vi.fn();
		mode.onInputCallback = submitted;
		for (const command of ["/goal Ship attended", "/goal-autopilot set Ship unattended"]) {
			await executeBuiltinSlashCommand(command, { ctx: mode });
		}
		expect(session.getGoalModeState()).toBeUndefined();
		expect(submitted).not.toHaveBeenCalled();
		expect(provider.calls).toHaveLength(0);
	});
});
