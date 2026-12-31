/**
 * Contracts: /vibe mode toggle on InteractiveMode. Vibe tools exist only while the mode is on;
 * entering activates exactly `read`, parent-owned `todo` and the vibe tools; exiting removes the
 * vibe tools and restores the pre-vibe active toolset exactly, including the empty set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { AutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm, VIBE_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import type { VibeSpawnOutcome, VibeToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { isDocumentWorkMode, type WorkModeId } from "@oh-my-pi/pi-coding-agent/work-modes/definitions";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal, pressKey } from "./helpers/mode-terminal";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { useModeHarness } from "./helpers/tcodingagen19";
import { finishedVibeRun, vibeParent } from "./helpers/Ucodingagen20";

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

/** Session config registering stub `tools` (built-in: `builtIns`) and stub vibe tools. */
const toolConfig = (tools: string[], builtIns = tools): Partial<AgentSessionConfig> => ({
	toolRegistry: new Map(tools.map(name => [name, stubTool(name)])),
	builtInToolNames: builtIns,
	createVibeTools: mode => [...VIBE_TOOL_NAMES, ...(isDocumentWorkMode(mode) ? ["write", "edit"] : [])].map(stubTool),
});

const vibeEntryCount = (manager: SessionManager): number =>
	manager.getEntries().filter(entry => entry.type === "mode_change" && entry.mode === "vibe").length;

const piTools = ["bash", "edit", "eval", "grep", "read", "task", "todo", "wait", "write"];
const piRequirementsTools = ["edit", "read", "todo", "write", ...VIBE_TOOL_NAMES].toSorted();

/** Drain the microtasks in which an unguarded schedule would act. */
async function ticks(): Promise<void> {
	for (let index = 0; index < 5; index++) await Promise.resolve();
}

const workModes = [
	{ command: "requirements", prefix: "/req", extraTools: ["write", "edit"], other: "team" } as const,
	{ command: "solution", prefix: "/sol", extraTools: ["write", "edit"], other: "requirements" } as const,
	{ command: "team", prefix: "/te", extraTools: [], other: "requirements" } as const,
];

function showsMode(rows: readonly string[], command: WorkModeId | "vibe"): boolean {
	// Ignore the mode notices and the warning shown when another mode is requested.
	const label = command === "vibe" ? /\bVibe\b(?! mode\b)/ : new RegExp(`(?<!Exit )/${command}\\b(?! mode\\b)`);
	return rows.some(row => label.test(row));
}

interface Fixture {
	session: AgentSession;
	mode: InteractiveMode;
	term: ModeTerminal;
}

function liveTeamParent(manager: AsyncJobManager, session: AgentSession) {
	return vibeParent(manager, {
		getAgentId: () => session.getAgentId() ?? null,
		getSessionId: () => session.sessionManager.getSessionId(),
		getSessionFile: () => session.sessionFile ?? null,
		getAgentSession: () => session,
		sessionManager: session.sessionManager,
	});
}

describe("InteractiveMode vibe mode toggle", () => {
	let streamFn: StreamFn | undefined;
	let storage: FileSessionStorage;
	const fixtures: Fixture[] = [];

	// Registered before the harness's own teardown so extra shells stop while the
	// global settings singleton is still initialized.
	afterEach(async () => {
		while (fixtures.length > 0) await close(fixtures[0]!);
		VibeSessionRegistry.resetGlobalForTests();
	});

	const h = useModeHarness({
		eventBus: true,
		sessionManager: dir => SessionManager.create(dir, dir, (storage = new FileSessionStorage())),
		agent: {
			convertToLlm,
			streamFn: (...args) => {
				if (!streamFn) throw new Error("No test stream configured");
				return streamFn(...args);
			},
		},
		session: () => toolConfig(["read", "todo"]),
	});

	beforeEach(() => {
		streamFn = undefined;
		VibeSessionRegistry.resetGlobalForTests();
		// prompt() preflights credentials via modelRegistry.getApiKey.
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue("test-key");
	});

	/** Route a decoded Enter and observe its async handler separately. */
	function submitCommand(text: string, mode = h.mode): Promise<void> {
		const { composer } = mode;
		composer.setText(text);
		const submit = composer.onSubmit!;
		const finished = Promise.withResolvers<void>();
		composer.onSubmit = (...args) => {
			composer.onSubmit = submit;
			finished.resolve(Promise.resolve(submit(...args)));
		};
		pressKey(mode.shell, "enter");
		return finished.promise;
	}

	async function submitModeTask({ mode, session }: Fixture, command: WorkModeId, task: string): Promise<void> {
		const pending = mode.getUserInput();
		await submitCommand(`/${command} ${task}`, mode);
		expect(mode.onInputCallback).toBeUndefined();
		const input = await pending;
		expect(input.text).toBe(task);
		expect(mode.markPendingSubmissionStarted(input)).toBe(true);
		try {
			await session.prompt(input.text, {
				images: input.images,
				streamingBehavior: input.streamingBehavior ?? "followUp",
			});
		} finally {
			mode.finishPendingSubmission(input);
		}
		await session.waitForIdle();
	}

	/** Another session over stub `tools` (built-in: `builtIns`), with its own mode. */
	function openMode(tools: string[], builtIns = tools, config: Partial<AgentSessionConfig> = {}): Fixture {
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: h.model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: (...args) => streamFn!(...args),
			}),
			sessionManager: SessionManager.create(h.dir, h.dir),
			settings: Settings.isolated(),
			modelRegistry: h.modelRegistry,
			...toolConfig(tools, builtIns),
			...config,
		});
		const term = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus(), term.frame);
		const fixture = { session, mode, term };
		fixtures.push(fixture);
		return fixture;
	}

	async function openPiMode(
		kit: LeanSessionKit,
		sessionManager = SessionManager.create(h.dir, h.dir),
		flags: string[] = [],
		overrides: { mcpManager?: MCPManager; enableMCP?: boolean; model?: Model } = {},
	): Promise<Fixture> {
		const settings = Settings.isolated({
			"startup.quiet": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"tools.approvalMode": "yolo",
		});
		const args = parseArgs(["--pi", "--cwd", h.dir, ...flags]);
		if (args.maxContext !== undefined) settings.maxContext = args.maxContext;
		const options = await buildSessionOptions(args, [], undefined, kit.modelRegistry, settings);
		const eventBus = new EventBus();
		const session = await kit.start({
			...options,
			...overrides,
			bindProcessState: false,
			eventBus,
			settings,
			sessionManager,
		});
		session.agent.streamFn = (...args) => {
			if (!streamFn) throw new Error("No test stream configured");
			return streamFn(...args);
		};
		const term = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus, term.frame);
		const fixture = { session, mode, term };
		fixtures.push(fixture);
		return fixture;
	}

	async function close(fixture: Fixture): Promise<void> {
		fixtures.splice(fixtures.indexOf(fixture), 1);
		fixture.mode.stop();
		await fixture.mode.shell.stop();
		fixture.term.dispose();
		await fixture.session.dispose();
	}

	/** Inits `fixture`, activates `active`, enters the mode and persists the session; returns its file. */
	async function persistVibe(
		{ session, mode }: Fixture = h,
		active?: string[],
		workModeId?: WorkModeId,
	): Promise<string> {
		await mode.init({ suppressWelcomeIntro: true });
		if (active) await session.setActiveToolsByName(active);
		await mode.handleVibeModeCommand(undefined, undefined, workModeId);
		await session.sessionManager.ensureOnDisk();
		const file = session.sessionFile;
		if (!file) throw new Error("Expected persisted session file");
		return file;
	}

	/** A session file on disk whose last mode change is `modeName`. */
	async function storedSession(modeName: "vibe" | "none"): Promise<string> {
		const manager = SessionManager.create(h.dir, h.dir);
		manager.appendModeChange(modeName);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected target session file");
		await manager.close();
		return file;
	}

	/**
	 * Provider calls record whether they carried the Vibe directive and their tool names; call
	 * number `hang` streams until aborted; all other calls finish at once.
	 */
	function scriptStream(hang?: number) {
		const calls: { vibe: boolean; tools: string[]; messages: Message[] }[] = [];
		const hung = Promise.withResolvers<void>();
		streamFn = (_model, context, options) => {
			calls.push({
				vibe: JSON.stringify(context).includes("<vibe-mode>"),
				tools: (context.tools ?? []).map(tool => tool.name),
				messages: [...context.messages],
			});
			const hanging = calls.length === hang;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				if (!hanging) return stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
				const aborted = () =>
					stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
				options?.signal?.addEventListener("abort", aborted, { once: true });
				hung.resolve();
			});
			return stream;
		};
		return { calls, hung: hung.promise };
	}

	it.each<{ name: string; builtIns: string[]; inVibe: string[] }>([
		{ name: "preserves the parent Todo tool", builtIns: ["read", "todo"], inVibe: ["read", "todo"] },
		{ name: "keeps a same-named non-built-in Todo tool unavailable", builtIns: ["read"], inVibe: ["read"] },
	])("$name in Vibe mode and restores the exact pre-vibe toolset on exit", async ({ builtIns, inVibe }) => {
		const { session, mode } = openMode(["read", "todo"], builtIns);
		const all = ["read", "todo"];
		expect(session.getAllToolNames().toSorted()).toEqual(all);
		expect(session.getActiveToolNames()).toEqual([]);

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(true);
		expect(session.getActiveToolNames().toSorted()).toEqual([...inVibe, ...VIBE_TOOL_NAMES].toSorted());
		expect(session.getAllToolNames().toSorted()).toEqual([...all, ...VIBE_TOOL_NAMES].toSorted());

		// Toggle off: the empty previous toolset comes back; only the ephemeral vibe tools leave the registry.
		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(session.getActiveToolNames()).toEqual([]);
		expect(session.getAllToolNames().toSorted()).toEqual(all);
	});

	it.each<{ as: string; mounted: string[] }>([
		{ as: "a tool", mounted: [] },
		{ as: "a bash command", mounted: ["rewind"] },
	])("asks for a rewind of an open checkpoint outside Vibe mode only, with rewind as $as", async ({ mounted }) => {
		const names = ["read", "bash", "rewind"];
		const toolRegistry = new Map(names.map(name => [name, stubTool(name)]));
		toolRegistry.get("rewind")!.loadMode = "discoverable";
		const { session, mode } = openMode(names, names, {
			toolRegistry,
			toolCommands: {
				tools: toolRegistry,
				mountedNames: new Set(mounted),
				builtInNames: new Set(names),
				isActive: name => session.getActiveToolNames().includes(name),
			},
		});
		await session.setActiveToolsByName(names);
		expect(session.getMountedToolCommandNames()).toEqual(mounted);
		session.setCheckpointState({
			checkpointMessageCount: 0,
			checkpointEntryId: null,
			startedAt: new Date().toISOString(),
		});

		const { calls } = scriptStream();
		const answer = streamFn!;
		let first = 0;
		streamFn = (...args) => {
			// The model never rewinds: closing the checkpoint at the first reminder bounds the loop.
			if (calls.length > first) session.setCheckpointState(undefined);
			return answer(...args);
		};
		const requestsFor = async (text: string) => {
			first = calls.length;
			await session.prompt(text);
			await session.waitForIdle();
			return calls.length - first;
		};

		await mode.handleVibeModeCommand();
		expect(await requestsFor("Delegate this")).toBe(1);
		await mode.handleVibeModeCommand();
		expect(await requestsFor("Back to work")).toBe(2);
	});

	it("removes the Vibe directive from provider context on exit, also when queued during a model turn", async () => {
		const { calls, hung } = scriptStream(1);
		const prompt = h.session.prompt("Start normally");
		await hung;
		await h.mode.handleVibeModeCommand();
		const queued = h.session.agent.peekSteeringQueue();
		expect(queued.some(m => m.role === "custom" && m.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE)).toBe(true);

		await h.mode.handleVibeModeCommand();
		await prompt;
		await h.session.waitForIdle();
		await h.session.prompt("Use the restored tools");
		await h.mode.handleVibeModeCommand();
		await h.session.prompt("Delegate this");
		await h.mode.handleVibeModeCommand();
		await h.session.prompt("Use the restored tools");
		expect(calls.map(call => call.vibe)).toEqual([false, false, true, false]);
	});

	it.each([true, false])("mentions Todo in Team instructions only when available (%s)", async todo => {
		const fixture = openMode(todo ? ["read", "todo"] : ["read"]);
		const { mode, session } = fixture;
		const { calls } = scriptStream();
		try {
			await mode.handleVibeModeCommand(undefined, undefined, "team");
			await session.prompt("Delegate the report export.");
			expect(calls[0]?.tools.includes("todo")).toBe(todo);
			const instructions = JSON.stringify(calls[0]?.messages);
			expect(instructions.includes("`todo`")).toBe(todo);
		} finally {
			await close(fixture);
		}
	});

	it("omits persisted Vibe directives from restored model context", () => {
		h.session.sessionManager.appendCustomMessageEntry(
			VIBE_MODE_CONTEXT_MESSAGE_TYPE,
			"<vibe-mode>stale</vibe-mode>",
			false,
		);
		const restored = convertToLlm(h.session.sessionManager.buildSessionContext().messages);
		expect(JSON.stringify(restored)).not.toContain("<vibe-mode>");
	});

	/**
	 * Exits Vibe during a model turn, running `queue` while teardown holds after its abort: the
	 * turn is cancelled, and nothing queued resumes the model until the vibe tools are gone.
	 */
	async function exitWhileQueued(queue: () => Promise<unknown>, during?: () => Promise<unknown>): Promise<void> {
		const { calls, hung } = scriptStream(1);
		await h.mode.handleVibeModeCommand();
		const prompt = h.session.prompt("Delegate this");
		await hung;
		expect(h.session.isStreaming).toBe(true);
		await during?.();
		const abortSettled = Promise.withResolvers<void>();
		const releaseTeardown = Promise.withResolvers<void>();
		const abort = h.session.abort.bind(h.session);
		vi.spyOn(h.session, "abort").mockImplementation(async options => {
			await abort(options);
			abortSettled.resolve();
			await releaseTeardown.promise;
		});
		const exit = h.mode.handleVibeModeCommand();
		await abortSettled.promise;
		await queue();
		await ticks();
		expect(calls).toHaveLength(1);
		releaseTeardown.resolve();

		await exit;
		await prompt;
		await h.session.waitForIdle();
		expect(calls).toHaveLength(2);
		for (const name of VIBE_TOOL_NAMES) expect(calls[1]!.tools).not.toContain(name);
		expect(h.session.getVibeModeState()).toBeUndefined();
		expect(h.session.getToolByName("vibe_spawn")).toBeUndefined();
	}

	it("cancels the turn and holds a user steer queued during Vibe teardown until the tools are removed", async () => {
		await exitWhileQueued(async () => {
			// The regular queue path clears its retry block, but must not clear the mode-exit suppression.
			await h.session.steer("and then do the other thing");
			await ticks();
			expect(h.session.agent.peekSteeringQueue()).toHaveLength(1);
		});
	});

	it("holds IRC wakes during Vibe teardown until the tools are removed", async () => {
		const irc = (id: string, body: string) =>
			h.session.deliverIrcMessage({ id, from: "peer", to: "me", body, ts: Date.now() });
		await exitWhileQueued(
			() => irc("m2", "second"),
			() => irc("m1", "first"),
		);
		const incoming = h.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "irc:incoming",
		);
		expect(incoming).toHaveLength(2);
	});

	it("preserves workers, Todo access, mode metadata and the active model on a same-session reload", async () => {
		const sessionFile = await persistVibe();
		const registry = VibeSessionRegistry.global();
		const suspend = vi.spyOn(registry, "suspendScope");
		const terminate = vi.spyOn(registry, "killAll");
		const rehydrate = registry.rehydrate.bind(registry);
		let rehydrateModel: string | undefined;
		vi.spyOn(registry, "rehydrate").mockImplementation(async parent => {
			rehydrateModel = parent.getActiveModelString?.();
			return rehydrate(parent);
		});

		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readText = storage.readText.bind(storage);
		vi.spyOn(storage, "readText").mockImplementation(async filePath => {
			if (filePath === sessionFile) {
				reading.resolve();
				await release.promise;
			}
			return readText(filePath);
		});
		const switching = h.session.switchSession(sessionFile);
		await reading.promise;
		// Workers are suspended before the transcript is reread.
		const suspendedBeforeRead = suspend.mock.calls.length;
		release.resolve();
		expect(await switching).toBe(true);
		expect(suspendedBeforeRead).toBe(1);

		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "todo", ...VIBE_TOOL_NAMES]));
		expect(suspend).toHaveBeenCalledTimes(1);
		expect(terminate).not.toHaveBeenCalled();
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);
		// Workers resolve against the reopened session's active model, not the settings default.
		expect(rehydrateModel).toBe(`${h.model.provider}/${h.model.id}`);
	});

	// A source in vibe takes the teardown path that keeps the reduced live set, so re-entry must take
	// the target's persisted snapshot. A source outside vibe keeps its freshly built live set (here
	// with `bash`), which a stale persisted snapshot must not override.
	it.each<{ from: string; targetTools: string[]; sourceInVibe: boolean }>([
		{ from: "one vibe session into another", targetTools: ["read", "todo", "bash"], sourceInVibe: true },
		{ from: "outside vibe mode into a vibe session", targetTools: ["read", "todo"], sourceInVibe: false },
	])("restores the full pre-vibe toolset after switching from $from", async ({ targetTools, sourceInVibe }) => {
		const target = openMode(targetTools);
		const targetFile = await persistVibe(target, targetTools);
		expect(target.session.getActiveToolNames()).not.toContain("bash");
		await close(target);

		const all = ["bash", "read", "todo"];
		const { session, mode } = openMode(all);
		await mode.init({ suppressWelcomeIntro: true });
		await session.setActiveToolsByName(all);
		if (sourceInVibe) await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(sourceInVibe);

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(mode.vibeModeEnabled).toBe(true);
		expect(session.getActiveToolNames()).not.toContain("bash");

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(session.getActiveToolNames().toSorted()).toEqual(all);
	});

	it("suspends the old scope without tombstones when switching to another vibe parent", async () => {
		await persistVibe();
		const originalSessionId = h.session.sessionManager.getSessionId();
		const targetFile = await storedSession("vibe");
		const registry = VibeSessionRegistry.global();
		const suspend = vi.spyOn(registry, "suspendScope");
		const terminate = vi.spyOn(registry, "killAll");

		expect(await h.session.switchSession(targetFile)).toBe(true);
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(suspend).toHaveBeenCalledTimes(1);
		expect(suspend.mock.calls[0]?.[0]).toMatchObject({ parentSessionId: originalSessionId });
		expect(terminate).not.toHaveBeenCalled();
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);
	});

	it("does not clobber the target's active tools with the source snapshot when switching out of vibe", async () => {
		// The source's pre-vibe snapshot is empty; vibe activates read, parent-owned todo and the vibe tools.
		await persistVibe();
		expect(await h.session.switchSession(await storedSession("none"))).toBe(true);
		expect(h.mode.vibeModeEnabled).toBe(false);
		// The vibe tools are gone, but the genuinely active `read` and `todo` survive.
		expect(h.session.getActiveToolNames()).toEqual(["read", "todo"]);
	});

	it("rejects new, drop, fork, and move transitions at the AgentSession boundary while vibe is active", async () => {
		const sessionFile = await persistVibe();
		const entryId = h.session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		for (const transition of [
			() => h.session.newSession(),
			() => h.session.newSession({ drop: true }),
			() => h.session.fork(),
			() => h.session.fork(entryId),
			() => h.session.moveSession(path.join(h.dir, "other-project")),
		]) {
			await expect(transition()).rejects.toThrow("Exit vibe mode first");
		}
		expect(h.session.sessionFile).toBe(sessionFile);
		expect(h.session.sessionManager.getCwd()).toBe(h.dir);
		expect(h.mode.vibeModeEnabled).toBe(true);
	});

	it("warns instead of rejecting for interactive session transitions while vibe is active", async () => {
		const sessionFile = await persistVibe();
		const warning = vi.spyOn(h.mode, "showWarning");
		await h.mode.handleClearCommand();
		await h.mode.handleForkCommand();
		await h.mode.handleMoveCommand(path.join(h.dir, "other-project"));
		expect(warning.mock.calls).toEqual(Array(3).fill(["Exit vibe mode first."]));
		expect(h.session.sessionFile).toBe(sessionFile);
		expect(h.mode.vibeModeEnabled).toBe(true);
	});

	it("/new stops the old Team worker and preserves the conversation without restoring Team", async () => {
		h.authStorage.keys.setRuntime(h.model.provider, "test-key");
		const manager = new AsyncJobManager({});
		const activeTools = ["read", "todo"];
		const fixture = openMode(activeTools, undefined, { ownedAsyncJobManager: manager });
		const { mode, session } = fixture;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let stoppedInSessionId: string | undefined;
		using _worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			const { signal } = options;
			const onAbort = () => release.resolve();
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			started.resolve();
			try {
				await release.promise;
				stoppedInSessionId = session.sessionManager.getSessionId();
				return finishedVibeRun(options);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		});
		try {
			const oldFile = await persistVibe(fixture, activeTools, "team");
			const oldId = session.sessionManager.getSessionId();
			const savedAnswer = { ...createAssistantMessage("Saved answer from the old session"), model: h.model.id };
			session.sessionManager.appendMessage(savedAnswer);
			const parent = vibeParent(manager, {
				cwd: h.dir,
				getAgentId: () => session.getAgentId() ?? null,
				getSessionId: () => oldId,
				getSessionFile: () => oldFile,
				sessionManager: session.sessionManager,
			});
			const registry = VibeSessionRegistry.global();
			const { id, jobId } = await registry.spawn(parent, { cli: "fast", prompt: "Run the job" });
			await started.promise;
			expect(manager.getJob(jobId)?.status).toBe("running");

			await submitCommand("/new", mode);

			expect(stoppedInSessionId).toBe(oldId);
			expect(registry.screens(parent)).toMatchObject([{ id, state: "dead" }]);
			expect(session.sessionManager.getSessionId()).not.toBe(oldId);
			expect(session.sessionFile).not.toBe(oldFile);
			expect(session.sessionManager.isSessionOnDisk()).toBe(true);
			expect(session.sessionManager.buildSessionContext().messages).toEqual([]);
			expect(mode.vibeModeEnabled).toBe(false);
			expect(session.getActiveToolNames().toSorted()).toEqual(activeTools);

			expect(await session.switchSession(oldFile)).toBe(true);
			expect(session.sessionManager.getSessionId()).toBe(oldId);
			expect(session.sessionManager.buildSessionContext().messages).toContainEqual(
				expect.objectContaining({ role: "assistant", content: savedAnswer.content }),
			);
			expect(mode.vibeModeEnabled).toBe(false);
			expect(session.getVibeModeState()).toBeUndefined();
			expect(session.getAllToolNames().toSorted()).toEqual(activeTools);
		} finally {
			release.resolve();
			await close(fixture);
		}
	});

	it("returns a delayed initial work-mode skill to the draft after /new", async () => {
		const { mode, session, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		const skillPath = path.join(h.dir, "slow.md");
		await Bun.write(skillPath, "---\nname: slow\n---\nOnly run from the original work mode.\n");
		mode.skillCommands.set("skill:slow", {
			name: "slow",
			description: "",
			filePath: skillPath,
			baseDir: h.dir,
			source: "test",
		});
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const build = session.buildUserSkillPrompt.bind(session);
		vi.spyOn(session, "buildUserSkillPrompt").mockImplementation(async (...args) => {
			reading.resolve();
			await release.promise;
			return build(...args);
		});
		const dispatched = vi.spyOn(session, "promptCustomMessage");
		const audio = { type: "audio" as const, mimeType: "audio/mpeg", data: "AAAA" };
		const initial = submitCommand("/requirements /skill:slow original request");
		try {
			await reading.promise;
			await submitCommand("/new");
			mode.composer.setText("newer draft");
			mode.composer.attachAudio(audio, { link: "newer-recording.mp3" });
		} finally {
			release.resolve();
			await initial;
		}
		expect(dispatched).not.toHaveBeenCalled();
		expect(session.sessionManager.buildSessionContext().messages).toEqual([]);
		expect(mode.composer.text()).toStartWith("/requirements /skill:slow original request\n\nnewer draft");
		expect(mode.composer.pendingAudios).toEqual([audio]);
		expect(mode.composer.pendingAudioLinks).toEqual(["newer-recording.mp3"]);
		await term.waitFor(rows => rows.some(row => row.includes("returned to the draft")));
	});

	it.each(["/new", "/delete"] as const)("%s respects work mode in a --no-session conversation", async command => {
		const sessionManager = SessionManager.inMemory(h.dir);
		const { mode, session, term } = openMode(["read", "todo"], undefined, { sessionManager });
		await mode.init({ suppressWelcomeIntro: true });
		await mode.handleVibeModeCommand(undefined, undefined, "requirements");
		const oldId = sessionManager.getSessionId();
		const message = { role: "user", content: "Only in memory", timestamp: Date.now() } as const;
		sessionManager.appendMessage(message);

		await submitCommand(command, mode);

		expect(session.sessionFile).toBeUndefined();
		const messages = sessionManager.buildSessionContext().messages;
		if (command === "/new") {
			expect(mode.vibeModeEnabled).toBe(false);
			expect(session.getVibeModeState()).toBeUndefined();
			expect(sessionManager.getSessionId()).not.toBe(oldId);
			expect(messages).toEqual([]);
		} else {
			await term.waitFor(rows => rows.some(row => row.includes("Nothing to delete")));
			expect(mode.vibeModeEnabled).toBe(false);
			expect(session.getVibeModeState()).toBeUndefined();
			expect(sessionManager.getSessionId()).toBe(oldId);
			expect(messages).toContainEqual(message);
		}
	});

	it.each([undefined, "team", "requirements"] as const)(
		"/delete exits %s mode before removing the current session",
		async workModeId => {
			const sessionFile = await persistVibe(h, undefined, workModeId);
			const sessionId = h.session.sessionId;

			const deletion = submitCommand("/delete");
			await h.term.waitFor(rows => rows.some(row => row.includes("Delete current session?")));
			h.term.press("up");
			h.term.press("enter");
			await deletion;

			expect(await Bun.file(sessionFile).exists()).toBe(false);
			expect(h.session.sessionId).not.toBe(sessionId);
			expect(h.session.getVibeModeState()).toBeUndefined();
		},
	);

	it("/delete reports a failed removal instead of showing success", async () => {
		const file = await persistVibe(h, undefined, "team");
		const oldId = h.session.sessionId;
		using _drop = vi.spyOn(h.session.sessionManager, "dropSession").mockRejectedValue(new Error("Access denied"));

		const deletion = submitCommand("/delete");
		await h.term.waitFor(rows => rows.some(row => row.includes("Delete current session?")));
		h.term.press("up");
		h.term.press("enter");
		await deletion;

		await h.term.waitFor(rows => rows.some(row => row.includes("Access denied")));
		expect(h.term.text()).not.toContain("Session deleted");
		expect(h.session.sessionId).not.toBe(oldId);
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("/delete does not leave Vibe active when mode entry is still in progress", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.session.sessionManager.ensureOnDisk();
		const sessionFile = h.session.sessionFile!;
		const activation = Promise.withResolvers<void>();
		const activate = h.session.activateVibeTools.bind(h.session);
		vi.spyOn(h.session, "activateVibeTools").mockImplementation(async (...args) => {
			await activation.promise;
			await activate(...args);
		});

		const entering = h.mode.handleVibeModeCommand();
		const deleting = h.mode.handleDeleteCommand();
		try {
			await h.term.waitFor(rows => rows.some(row => row.includes("Delete current session?")));
			h.term.press("up");
			h.term.press("enter");
			expect(await Bun.file(sessionFile).exists()).toBe(true);
		} finally {
			activation.resolve();
			await Promise.all([entering, deleting]);
		}

		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(h.session.getVibeModeState()).toBeUndefined();
	});

	it.each(["/new", "in-memory /delete"])("%s waits for a slow Team worker to stop", async command => {
		h.authStorage.keys.setRuntime(h.model.provider, "test-key");
		const manager = new AsyncJobManager({});
		const memory = command !== "/new";
		const fixture = openMode(["read", "todo"], undefined, {
			ownedAsyncJobManager: manager,
			...(memory ? { sessionManager: SessionManager.inMemory(h.dir) } : {}),
		});
		const { mode, session, term } = fixture;
		const started = Promise.withResolvers<void>();
		const stopWorker = Promise.withResolvers<void>();
		const registry = VibeSessionRegistry.global();
		registry.setTeardownGraceForTesting(10);
		using _worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			started.resolve();
			await stopWorker.promise;
			return finishedVibeRun(options);
		});
		const waitingForCleanup = Promise.withResolvers<void>();
		const waitForWorkerTeardown = registry.waitForWorkerTeardown.bind(registry);
		using _cleanup = vi.spyOn(registry, "waitForWorkerTeardown").mockImplementation(scope => {
			waitingForCleanup.resolve();
			return waitForWorkerTeardown(scope);
		});

		let replacing: Promise<void> | undefined;
		try {
			let file: string | undefined;
			if (memory) {
				await mode.init({ suppressWelcomeIntro: true });
				await mode.handleVibeModeCommand(undefined, undefined, "team");
			} else {
				file = await persistVibe(fixture, undefined, "team");
			}
			const id = session.sessionId;
			const parent = vibeParent(manager, {
				cwd: h.dir,
				getAgentId: () => session.getAgentId() ?? null,
				getSessionId: () => id,
				getSessionFile: () => file ?? null,
				getAgentSession: () => session,
				sessionManager: session.sessionManager,
			});
			await registry.spawn(parent, { cli: "fast", prompt: "Run the job" });
			await started.promise;

			replacing = memory ? mode.handleDeleteCommand() : mode.handleNewCommand();
			await waitingForCleanup.promise;
			await term.settle();
			expect(session.sessionId).toBe(id);
			term.press("shift+tab");
			await term.waitFor(rows => rows.some(row => row.includes("Wait for the session change")));
			expect(mode.planModeEnabled).toBe(false);
			await mode.handleVibeModeCommand(undefined, undefined, "team");
			await term.waitFor(rows => rows.some(row => row.includes("Wait for the session change")));
			if (memory) expect(term.text()).not.toContain("Nothing to delete");

			stopWorker.resolve();
			await replacing;
			expect(mode.vibeModeEnabled).toBe(false);
			if (file) {
				expect(session.sessionId).not.toBe(id);
				expect(await Bun.file(file).exists()).toBe(true);
			} else {
				await term.waitFor(rows => rows.some(row => row.includes("Nothing to delete")));
				expect(session.sessionId).toBe(id);
			}
		} finally {
			stopWorker.resolve();
			await replacing;
			await close(fixture);
		}
	});

	it.each([
		{ scenario: "the current Team", resume: false },
		{ scenario: "a Team just resumed after switching away", resume: true },
	])("/delete confirms first and waits for late worker cleanup in $scenario", async ({ resume }) => {
		h.authStorage.keys.setRuntime(h.model.provider, "test-key");
		const manager = new AsyncJobManager({});
		const fixture = openMode(["read", "todo"], undefined, { ownedAsyncJobManager: manager });
		const { mode, session, term } = fixture;
		const started = Promise.withResolvers<void>();
		const endTurn = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const registry = VibeSessionRegistry.global();
		registry.setTeardownGraceForTesting(10);
		using _worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			started.resolve();
			await endTurn.promise;
			options.onCleanupDeferred?.(cleanup.promise);
			return finishedVibeRun(options);
		});

		let deletion: Promise<void> | undefined;
		try {
			const file = await persistVibe(fixture, undefined, "team");
			const artifact = path.join(session.sessionManager.getArtifactsDir()!, "note.txt");
			await Bun.write(artifact, "Keep this until deletion can safely complete.");
			const id = session.sessionId;
			const parent = vibeParent(manager, {
				cwd: h.dir,
				getAgentId: () => session.getAgentId() ?? null,
				getSessionId: () => id,
				getSessionFile: () => file,
				sessionManager: session.sessionManager,
			});
			const { jobId } = await registry.spawn(parent, { cli: "fast", prompt: "Run the job" });
			await started.promise;

			const cancelled = mode.handleDeleteCommand();
			await term.waitFor(rows => rows.some(row => row.includes("Delete current session?")), 1500);
			term.press("enter"); // No is the safe default.
			await cancelled;
			expect(manager.getJob(jobId)?.status).toBe("running");
			expect(mode.vibeModeEnabled).toBe(true);
			expect(await Bun.file(file).exists()).toBe(true);

			if (resume) {
				expect(await session.switchSession(await storedSession("none"))).toBe(true);
				expect(manager.getJob(jobId)?.status).toBe("cancelled");
				expect(await session.switchSession(file)).toBe(true);
				expect(mode.vibeModeEnabled).toBe(true);
			}

			await term.waitFor(rows => !rows.some(row => row.includes("Delete current session?")), 1500);
			deletion = mode.handleDeleteCommand();
			await term.waitFor(rows => rows.some(row => row.includes("Delete current session?")), 1500);
			term.press("up");
			term.press("enter");
			await term.waitFor(() => !mode.vibeModeEnabled, 1500);
			await term.settle();
			expect(manager.getJob(jobId)?.status).toBe("cancelled");
			expect(await Bun.file(file).exists()).toBe(true);
			expect(session.sessionId).toBe(id);

			endTurn.resolve();
			await manager.getJob(jobId)?.promise;
			expect(await Bun.file(file).exists()).toBe(true);
			expect(await Bun.file(artifact).exists()).toBe(true);
			cleanup.resolve();
			await deletion;
			expect(session.sessionId).not.toBe(id);
			expect(await Bun.file(file).exists()).toBe(false);
			expect(await Bun.file(artifact).exists()).toBe(false);
		} finally {
			endTurn.resolve();
			cleanup.resolve();
			pressKey(mode.shell, "escape");
			await deletion;
			await close(fixture);
		}
	});

	it("/delete does not transfer confirmation to a replacement session", async () => {
		const oldFile = await persistVibe();
		const { mode, session, term } = h;
		const switching = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const warning = vi.spyOn(mode, "showWarning");
		const flush = session.sessionManager.flush.bind(session.sessionManager);
		vi.spyOn(session.sessionManager, "flush").mockImplementationOnce(async () => {
			switching.resolve();
			await release.promise;
			await flush();
		});
		const deleting = mode.handleDeleteCommand();
		await term.waitFor(rows => rows.some(row => row.includes("Delete current session?")), 1500);
		const replacing = mode.handleNewCommand();
		try {
			await switching.promise;
			pressKey(mode.shell, "up");
			pressKey(mode.shell, "enter");
			await deleting;
		} finally {
			release.resolve();
			await replacing;
		}

		expect(warning).toHaveBeenCalledWith("Delete cancelled because the session is changing.");
		expect(session.sessionFile).not.toBe(oldFile);
		expect(await Bun.file(session.sessionFile!).exists()).toBe(true);
		expect(await Bun.file(oldFile).exists()).toBe(true);
	});

	it("keeps vibe mode and tools active after a real storage failure, then allows a retry", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.handleVibeModeCommand();
		const activeTools = h.session.getActiveToolNames();
		const failure = Object.assign(new Error("journal atomic publish failed"), { code: "ENOSPC" });
		vi.spyOn(storage, "writeTextAtomic").mockRejectedValueOnce(failure);

		expect(String(await h.mode.handleVibeModeCommand().catch(error => error))).toContain(
			"journal atomic publish failed",
		);
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(h.session.getVibeModeState()).toEqual({ enabled: true });
		expect(h.session.getActiveToolNames()).toEqual(activeTools);
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);

		await h.mode.handleVibeModeCommand();
		expect(h.mode.vibeModeEnabled).toBe(false);
	});

	it.each([
		{
			branch: "a tree branch",
			// A user turn taken in vibe mode, so the branch carries the vibe mode_change entry.
			take: async (session: AgentSession) => {
				const entryId = session.sessionManager.appendMessage({
					role: "user",
					content: "go",
					timestamp: Date.now(),
				});
				await session.sessionManager.ensureOnDisk();
				return session.branch(entryId);
			},
		},
		{
			branch: "a /btw branch",
			take: async (session: AgentSession) => {
				await session.sessionManager.ensureOnDisk();
				const { sessionManager } = session;
				const answer = createAssistantMessage("because reasons");
				return session.branchFromBtw("why?", answer, sessionManager.getLeafId()!, sessionManager.getSessionId());
			},
		},
	])("exits vibe mode after $branch re-anchors the owner scope (issue #10468)", async ({ take }) => {
		// Status-line worktree discovery hits the native VCS addon during init; short-circuit it.
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		await h.mode.init({ suppressWelcomeIntro: true });
		h.session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() - 2 });
		h.session.sessionManager.appendMessage(createAssistantMessage("seed response"));
		await h.mode.handleVibeModeCommand();
		const originalSessionId = h.session.sessionManager.getSessionId();

		expect((await take(h.session)).cancelled).toBe(false);
		expect(h.session.sessionManager.getSessionId()).not.toBe(originalSessionId);
		expect(h.mode.vibeModeEnabled).toBe(true);

		// Before the fix the owner scope stayed on the pre-branch session and this threw.
		await h.mode.handleVibeModeCommand();
		expect(h.mode.vibeModeEnabled).toBe(false);
		expect(h.session.getVibeModeState()).toBeUndefined();
	});

	it.each([
		{ order: "a concurrent /vibe joining activation", prompts: ["first prompt", "second prompt"] },
		{ order: "a skill vibe prompt before a concurrent plain prompt", prompts: ["/skill:skill-a do it", "plain"] },
		{ order: "a plain vibe prompt before a concurrent skill prompt", prompts: ["plain", "/skill:skill-a do it"] },
		{
			order: "two skill prompts behind a plain prompt",
			prompts: ["plain", "/skill:skill-a go", "/skill:skill-b go"],
		},
	])("keeps submission order for $order", async ({ prompts }) => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session, "activateVibeTools").mockImplementation(() => gate.promise);
		for (const id of ["a", "b"]) {
			const filePath = path.join(h.dir, `skill-${id}.md`);
			await Bun.write(filePath, `---\nname: skill-${id}\n---\nSkill ${id} body.\n`);
			const skill: Skill = { name: `skill-${id}`, description: "", filePath, baseDir: h.dir, source: "test" };
			h.mode.skillCommands.set(`skill:skill-${id}`, skill);
		}
		const order: string[] = [];
		vi.spyOn(h.session, "prompt").mockImplementation(async text => {
			order.push(text);
			return true;
		});
		vi.spyOn(h.session, "promptCustomMessage").mockImplementation(async message => {
			const text = typeof message.content === "string" ? message.content : "";
			order.push(`/skill:skill-${/Skill (\w) body/.exec(text)?.[1]}`);
			return true;
		});
		// Faithful main-loop dispatch: the waiter-delivered prompt travels the real
		// getUserInput → submit path, so waiter-vs-steer order is agent-visible.
		const loop = (async () => {
			const input = await h.mode.getUserInput();
			if (!h.mode.markPendingSubmissionStarted(input)) return;
			try {
				await h.session.prompt(input.text, {
					images: input.images,
					streamingBehavior: input.streamingBehavior ?? "followUp",
				});
			} finally {
				h.mode.finishPendingSubmission(input);
			}
		})();
		await ticks();

		// Each submit parks on tool activation; none dispatches on the stale toolset or overtakes another.
		const submitted: Promise<boolean>[] = [];
		for (const text of prompts) {
			submitted.push(h.mode.handleVibeModeCommand(text));
			await ticks();
		}
		expect(h.mode.vibeModeEnabled).toBe(false);
		expect(order).toEqual([]);

		gate.resolve();
		// Wall-clock bound: a skill parked on its successor's link stalls >=2s (200 sequential 10ms
		// sleeps); the fixed path does millisecond-scale I/O. Fake timers cannot drive the file reads.
		const startedAt = performance.now();
		expect(await Promise.all(submitted)).toEqual(prompts.map(() => true));
		await loop;
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(order.map(text => text.split(" ")[0])).toEqual(prompts.map(text => text.split(" ")[0]));
		expect(performance.now() - startedAt).toBeLessThan(1500);
	});

	it("rejects another mode's task while plain /vibe is entering", async () => {
		const { mode, session } = h;
		const warning = vi.spyOn(mode, "showWarning");
		const { calls } = scriptStream();
		void mode.getUserInput();
		const waiter = mode.onInputCallback;
		const activating = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const activate = session.activateVibeTools.bind(session);
		vi.spyOn(session, "activateVibeTools").mockImplementation(async (...args) => {
			activating.resolve();
			await gate.promise;
			await activate(...args);
		});

		const entering = mode.handleVibeModeCommand();
		await activating.promise;
		const rejected = mode.handleVibeModeCommand("Must not run", undefined, "requirements");
		gate.resolve();
		await entering;

		expect(await rejected).toBe(false);
		expect(warning).toHaveBeenCalledWith("Exit /vibe first.");
		expect(session.getVibeModeState()).toEqual({ enabled: true });
		expect(mode.onInputCallback).toBe(waiter);
		expect(session.queuedMessageCount).toBe(0);
		expect(calls).toEqual([]);
	});

	it.each(["vibe", "team"] as const)(
		"finishes steering /%s into the live turn before allowing exit",
		async command => {
			const { mode, session } = h;
			const workModeId = command === "team" ? command : undefined;
			await session.setActiveToolsByName(["read"]);
			const { calls, hung } = scriptStream(1);
			const prompt = session.prompt("Start normally");
			await hung;
			const abort = vi.spyOn(session, "abort");

			const sending = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const sendContext = session.sendVibeModeContext.bind(session);
			vi.spyOn(session, "sendVibeModeContext").mockImplementation(async options => {
				sending.resolve();
				await release.promise;
				await sendContext(options);
			});

			const entering = mode.handleVibeModeCommand(undefined, undefined, workModeId);
			await sending.promise;
			const exiting = mode.handleVibeModeCommand("Do not run this task", undefined, workModeId);
			const abortedBeforeEntryFinished = abort.mock.calls.length > 0;
			release.resolve();

			try {
				expect(await Promise.all([entering, exiting])).toEqual([false, false]);
				expect(abortedBeforeEntryFinished).toBe(false);
				expect(mode.vibeModeEnabled).toBe(false);
				expect(session.getVibeModeState()).toBeUndefined();
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.sessionManager.buildSessionContext().mode).toBe("none");
			} finally {
				if (session.isStreaming) await session.abort();
				await prompt;
			}
			await session.waitForIdle();
			expect(session.queuedMessageCount).toBe(0);
			expect(calls).toHaveLength(1);
		},
	);

	it("quiesces the old turn before entering Requirements, then delivers queued input and the task once", async () => {
		const { mode, session } = h;
		const ordinary = ["bash", "read", "todo"];
		await session.refreshRpcHostTools([stubTool("bash")]);
		await session.setActiveToolsByName(ordinary);
		const { calls, hung } = scriptStream(1);
		const oldPrompt = session.prompt("Start with ordinary tools");
		await hung;
		await session.followUp("Unrelated follow-up");

		const abortSettled = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abort = session.abort.bind(session);
		vi.spyOn(session, "abort").mockImplementation(async options => {
			await abort(options);
			abortSettled.resolve();
			await release.promise;
		});
		const task = "Investigate access requirements";
		const entering = mode.handleVibeModeCommand(task, undefined, "requirements");
		try {
			expect(await Promise.race([abortSettled.promise.then(() => "aborted"), entering])).toBe("aborted");
			expect(session.getActiveToolNames().toSorted()).toEqual(ordinary);
			expect(session.getVibeModeState()).toBeUndefined();
			await mode.handlePreciseModeCommand();
			expect(mode.preciseModeEnabled).toBe(false);
			await session.steer("Unrelated steer");
			await ticks();
			expect(calls).toHaveLength(1);
		} finally {
			release.resolve();
			if (session.isStreaming && !mode.vibeModeEnabled) await abort();
		}

		expect(await entering).toBe(true);
		await oldPrompt;
		await session.waitForIdle();
		expect(session.sessionManager.buildSessionContext().mode).toBe("vibe");
		expect(calls[0]!.tools.toSorted()).toEqual(ordinary);
		expect(calls.length).toBeGreaterThan(1);
		for (const call of calls.slice(1)) {
			expect(call.tools.toSorted()).toEqual(["read", "todo", "write", "edit", ...VIBE_TOOL_NAMES].toSorted());
		}
		const delivered = session.agent.state.messages.filter(message => message.role === "user");
		for (const text of ["Unrelated follow-up", "Unrelated steer", task]) {
			const matching = delivered.filter(({ content }) =>
				typeof content === "string"
					? content === text
					: content.some(part => part.type === "text" && part.text === text),
			);
			expect(matching).toHaveLength(1);
		}
	});

	it.each(workModes)("blocks /$command and its inline task in a --no-tools session", async ({ command }) => {
		const { mode, session } = openMode([], [], { restrictToolNames: true });
		const warning = vi.spyOn(mode, "showWarning");
		const prompt = vi.spyOn(session, "prompt");
		void mode.getUserInput();
		const waiter = mode.onInputCallback;

		expect(await mode.handleVibeModeCommand("Must not run", undefined, command)).toBe(false);
		expect(warning).toHaveBeenCalledWith(`/${command} is unavailable in a --no-tools session.`);
		expect(mode.onInputCallback).toBe(waiter);
		expect(prompt).not.toHaveBeenCalled();
		expect(session.queuedMessageCount).toBe(0);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getAllToolNames()).toEqual([]);
		expect(vibeEntryCount(session.sessionManager)).toBe(0);
	});

	it.each(workModes)("leaves /$command saved when restored with --no-tools", async ({ command, extraTools }) => {
		const target = openMode(["read", "todo"]);
		const file = await persistVibe(target, ["read", "todo"], command);
		await close(target);
		const restricted = openMode([], [], { restrictToolNames: true });
		await restricted.mode.init({ suppressWelcomeIntro: true });
		expect(await restricted.session.switchSession(file)).toBe(true);
		expect(restricted.session.getVibeModeState()).toBeUndefined();
		expect(restricted.session.getAllToolNames()).toEqual([]);
		expect(restricted.session.sessionManager.buildSessionContext()).toMatchObject({
			mode: "vibe",
			modeData: { workModeId: command },
		});
		await close(restricted);

		await h.mode.init({ suppressWelcomeIntro: true });
		expect(await h.session.switchSession(file)).toBe(true);
		expect(h.session.getVibeModeState()).toEqual({ enabled: true, workModeId: command });
		expect(h.session.getActiveToolNames().toSorted()).toEqual(
			["read", "todo", ...VIBE_TOOL_NAMES, ...extraTools].toSorted(),
		);
	});

	it.each(["solution", "requirements"] as const)("restores the selected tools on rewind before /%s", async command => {
		const { session, mode } = openMode(["grep", "read", "todo", "write", "edit"]);
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Check the project", timestamp: Date.now() });
		const answer = manager.appendMessage(createAssistantMessage("Project checked"));
		await mode.init({ suppressWelcomeIntro: true });
		await session.setActiveToolsByName(["grep", "read"]);
		await submitCommand(`/${command}`, mode);
		expect(session.getActiveToolNames()).not.toContain("grep");

		expect((await session.navigateTree(answer)).cancelled).toBe(false);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getActiveToolNames().toSorted()).toEqual(["grep", "read"]);
	});

	it.each(["startup", "switch"] as const)("restores the saved pre-Solution tools on %s", async route => {
		const target = openMode(["read", "todo"]);
		const file = await persistVibe(target, ["read"], "solution");
		await close(target);
		const restored = openMode(
			["read", "todo"],
			undefined,
			route === "startup" ? { sessionManager: await SessionManager.open(file, h.dir) } : {},
		);
		await restored.session.setActiveToolsByName(["read", "todo"]);
		await restored.mode.init({ suppressWelcomeIntro: true });
		if (route === "switch") expect(await restored.session.switchSession(file)).toBe(true);
		expect(restored.session.getVibeModeState()).toEqual({ enabled: true, workModeId: "solution" });

		await submitCommand("/solution", restored.mode);

		expect(restored.session.getActiveToolNames()).toEqual(["read"]);
		expect(restored.session.getVibeModeState()).toBeUndefined();
	});

	it.each(["vibe", "team", "solution"] as const)(
		"keeps the --pi tool set when restoring or toggling /%s",
		async command => {
			const target = openMode(["read", "todo"]);
			const workModeId = command === "vibe" ? undefined : command;
			const file = await persistVibe(target, ["read"], workModeId);
			await close(target);
			await using kit = new LeanSessionKit("pi-vibe-resume-");
			const fixture = await openPiMode(kit, await SessionManager.open(file, h.dir));
			const { session, mode } = fixture;
			try {
				await mode.init({ suppressWelcomeIntro: true });
				expect(session.getActiveToolNames().toSorted()).toEqual(piTools);
				expect(session.getVibeModeState()).toBeUndefined();

				const warning = vi.spyOn(mode, "showWarning");
				await submitCommand(`/${command}`, mode);
				expect(warning).toHaveBeenCalledWith(`/${command} is unavailable in a --pi session.`);
				expect(session.getActiveToolNames().toSorted()).toEqual(piTools);
				expect(session.sessionManager.buildSessionContext().mode).toBe("vibe");
			} finally {
				await close(fixture);
			}

			await h.mode.init({ suppressWelcomeIntro: true });
			expect(await h.session.switchSession(file)).toBe(true);
			expect(h.session.getVibeModeState()).toEqual(workModeId ? { enabled: true, workModeId } : { enabled: true });
		},
	);

	it.each(["ordinary", "team"])("resumes PI Requirements from %s without replay and restores tools", async source => {
		await using kit = new LeanSessionKit("pi-requirements-", { keys: ["openai"] });
		const manager = new MCPManager(h.dir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		const fixture = await openPiMode(kit, undefined, ["--max-context"], {
			mcpManager: manager,
			enableMCP: true,
		});
		const { mode, session } = fixture;
		const { calls } = scriptStream();
		const task = "Investigate access requirements";
		let file: string;
		try {
			await mode.init({ suppressWelcomeIntro: true });
			expect(session.getActiveToolNames().toSorted()).toEqual(piTools);
			await submitModeTask(fixture, "requirements", task);
			expect(calls).toHaveLength(1);
			expect(calls[0]!.tools.toSorted()).toEqual(piRequirementsTools);
			const submitted = calls[0]!.messages.filter(message => message.role === "user");
			expect(submitted).toHaveLength(1);
			expect(submitted[0]?.content).toContainEqual({ type: "text", text: task });

			await session.refreshMCPTools([
				{
					name: "mcp__knowledge_lookup",
					label: "Knowledge lookup",
					description: "Look up knowledge base entries",
					parameters: type({}),
					mcpServerName: "knowledge",
					mcpToolName: "lookup",
					mcpReadOnlyHint: true,
					async execute() {
						return { content: [{ type: "text", text: "Knowledge evidence" }] };
					},
				},
			]);
			expect(session.getActiveToolNames().toSorted()).toEqual(piRequirementsTools);
			await expect(session.getToolByName("read")!.execute("deny-resources", { path: "mcp://" })).rejects.toThrow(
				"No MCP manager available",
			);

			const disallowed = path.join(h.dir, "outside-requirements.md");
			await expect(
				session.getToolByName("write")!.execute("deny-pi-write", { path: disallowed, content: "not allowed" }),
			).rejects.toThrow("Requirements mode:");
			expect(await Bun.file(disallowed).exists()).toBe(false);
			await session.sessionManager.ensureOnDisk();
			file = session.sessionFile!;
		} finally {
			await close(fixture);
		}

		const ordinaryTools = ["grep", "read"];
		const ordinary = openMode(ordinaryTools);
		ordinary.session.agent.streamFn = session.agent.streamFn;
		await ordinary.session.setActiveToolsByName(ordinaryTools);
		await ordinary.mode.init({ suppressWelcomeIntro: true });
		if (source === "team") {
			await submitCommand("/team", ordinary.mode);
			expect(ordinary.session.getActiveToolNames()).not.toContain("grep");
		}
		expect(await ordinary.session.switchSession(file, { keepModel: true })).toBe(true);
		expect(ordinary.session.getVibeModeState()).toEqual({ enabled: true, workModeId: "requirements" });
		expect(ordinary.session.getActiveToolNames().toSorted()).toEqual(
			["edit", "read", "write", ...VIBE_TOOL_NAMES].toSorted(),
		);

		await submitCommand("/requirements", ordinary.mode);
		expect(ordinary.session.getVibeModeState()).toBeUndefined();
		expect(ordinary.session.getActiveToolNames().toSorted()).toEqual(ordinaryTools);
		expect(ordinary.session.settings.maxContext).toBeUndefined();
		expect(calls).toHaveLength(1);
	});

	it("resumes ordinary Requirements in PI and restores this launch's tools and window on exit", async () => {
		const target = openMode(["read", "todo"]);
		const file = await persistVibe(target, ["read"], "requirements");
		target.session.sessionManager.appendMessage({
			role: "user",
			content: "Earlier interview task",
			timestamp: Date.now(),
		});
		target.session.sessionManager.appendMessage(createAssistantMessage("Earlier interview reply"));
		await close(target);
		await using kit = new LeanSessionKit("pi-requirements-resume-", { keys: ["openai"] });
		const fixture = await openPiMode(kit, await SessionManager.open(file, h.dir), ["--max-context"]);
		const { mode, session } = fixture;
		const { calls } = scriptStream();
		try {
			await mode.init({ suppressWelcomeIntro: true });
			expect(session.getVibeModeState()).toEqual({ enabled: true, workModeId: "requirements" });
			expect(session.getActiveToolNames().toSorted()).toEqual(piRequirementsTools);
			expect(calls).toEqual([]);

			await submitCommand("/requirements", mode);
			expect(session.getVibeModeState()).toBeUndefined();
			await session.prompt("Continue outside Requirements.");
			expect(calls).toHaveLength(1);
			expect(calls[0]!.tools.toSorted()).toEqual(piTools);
			expect(session.settings.maxContext).toBe(true);
			expect(session.getContextUsage()).toMatchObject({ contextWindow: session.model!.contextWindow });
		} finally {
			await close(fixture);
		}
	});

	it.each(["none", "requirements"] as const)(
		"restores PI tools after leaving Requirements by switching to %s",
		async targetMode => {
			const target = openMode(["read"], undefined);
			const file =
				targetMode === "requirements"
					? await persistVibe(target, ["read"], targetMode)
					: await storedSession("none");
			await close(target);
			await using kit = new LeanSessionKit("pi-requirements-switch-", { keys: ["openai"] });
			const fixture = await openPiMode(kit);
			const { mode, session } = fixture;
			try {
				await mode.init({ suppressWelcomeIntro: true });
				const preludes = session.getEvalPreludes().map(prelude => prelude.name);
				await submitCommand("/requirements", mode);
				expect(session.getActiveToolNames().toSorted()).toEqual(piRequirementsTools);

				expect(await session.switchSession(file, { keepModel: true })).toBe(true);
				if (targetMode === "requirements") {
					expect(session.getActiveToolNames().toSorted()).toEqual(piRequirementsTools);
					await submitCommand("/requirements", mode);
				}
				expect(session.getVibeModeState()).toBeUndefined();
				expect(session.getActiveToolNames().toSorted()).toEqual(piTools);
				expect(session.getEvalPreludes().map(prelude => prelude.name)).toEqual(preludes);
			} finally {
				await close(fixture);
			}
		},
	);

	it.each(["enter", "exit"] as const)("cancels a pending PI retry when users %s Requirements", async transition => {
		await using kit = new LeanSessionKit("pi-requirements-retry-", { keys: ["openai-codex"] });
		const manager = new MCPManager(h.dir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		const fixture = await openPiMode(kit, undefined, ["--max-context"], {
			model: getBundledModel("openai-codex", "gpt-6.3-astra"),
			mcpManager: manager,
			enableMCP: false,
		});
		const { mode, session } = fixture;
		const provider = createMockModel({
			responses: [{ stopReason: "error", errorMessage: "HTTP 403 Forbidden" }],
			handler: { content: ["Done"] },
		});
		streamFn = provider.stream;
		const workerStarted = Promise.withResolvers<void>();
		const workerRelease = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		let retryStarted = false;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarted = true;
		});
		const wait = scheduler.wait.bind(scheduler);
		using _clock = vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
			const signal = options?.signal;
			if (!retryStarted || !signal) return wait(delay, options);
			waiting.resolve(signal);
			const abort = () => release.resolve();
			signal.addEventListener("abort", abort, { once: true });
			try {
				if (!signal.aborted) await release.promise;
				signal.throwIfAborted();
			} finally {
				signal.removeEventListener("abort", abort);
			}
		});
		using runScan = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			const signal = options.signal;
			const abort = () => workerRelease.resolve();
			signal?.addEventListener("abort", abort, { once: true });
			workerStarted.resolve();
			try {
				if (!signal?.aborted) await workerRelease.promise;
				return finishedVibeRun(options);
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		});
		try {
			await mode.init({ suppressWelcomeIntro: true });
			if (transition === "exit") await submitCommand("/requirements", mode);
			expect(provider.calls).toHaveLength(0);
			const oldPrompt = session.prompt("Old task");
			const signal = await waiting.promise;
			retryStarted = false;
			// A worker already running at agent_end owns the wake instead of the retry.
			let worker: VibeToolDetails["spawned"];
			if (transition === "exit") {
				const spawned = await session.getToolByName("vibe_spawn")!.execute("scan", {
					cli: "scan",
					prompt: "Check access policy.",
				});
				worker = (spawned.details as VibeToolDetails).spawned;
				if (!worker) throw new Error("Expected a Requirements scan");
				await workerStarted.promise;
				expect(runScan.mock.calls[0]?.[0].mcpManager).toBeUndefined();
			}

			await submitCommand("/requirements", mode);
			expect(signal.aborted).toBe(true);
			await oldPrompt;
			await session.waitForIdle();
			expect(provider.calls).toHaveLength(1);
			if (worker) {
				expect(session.asyncJobManager?.getJob(worker.jobId)?.status).toBe("cancelled");
				expect(runScan).toHaveBeenCalledTimes(1);
			}

			await session.prompt("New task after switching modes");
			expect(provider.calls).toHaveLength(2);
			expect(provider.calls[1]!.context.tools?.map(tool => tool.name).toSorted()).toEqual(
				transition === "enter" ? piRequirementsTools : piTools,
			);
			expect(session.settings.maxContext).toBe(true);
			expect(session.getContextUsage()).toMatchObject({ contextWindow: session.model!.contextWindow });
		} finally {
			unsubscribe();
			release.resolve();
			workerRelease.resolve();
			await close(fixture);
		}
	});

	it("still enters and restores plain /vibe in a restricted tool session", async () => {
		const target = openMode([], [], { restrictToolNames: true });
		const file = await persistVibe(target);
		expect(target.session.getVibeModeState()).toEqual({ enabled: true });
		await close(target);

		const restored = openMode([], [], { restrictToolNames: true });
		await restored.mode.init({ suppressWelcomeIntro: true });
		expect(await restored.session.switchSession(file)).toBe(true);
		expect(restored.session.getVibeModeState()).toEqual({ enabled: true });
	});

	it.each([...workModes, { command: "vibe", prefix: "/vi", extraTools: [], other: "requirements" } as const])(
		"completes /$command, blocks /$other, and toggles only with /$command",
		async ({ command, prefix, extraTools, other }) => {
			const { mode, session, term } = h;
			const label = command === "vibe" ? "Vibe" : `/${command}`;
			let provider: AutocompleteProvider | undefined;
			const setAutocomplete = mode.composer.setAutocomplete.bind(mode.composer);
			vi.spyOn(mode.composer, "setAutocomplete").mockImplementation(value => {
				provider = value as AutocompleteProvider | undefined;
				setAutocomplete(value);
			});
			await mode.init({ suppressWelcomeIntro: true });
			await mode.refreshSlashCommandState(h.dir, []);
			const suggestion = async (name: string, query: string) =>
				(await provider?.getSuggestions([query], 0, query.length))?.items.find(item => item.value === name);
			expect((await suggestion(command, prefix))?.description).toBe(`${label}: off`);

			const ordinary = ["bash", "read", "todo"];
			await session.refreshRpcHostTools([stubTool("bash")]);
			await session.setActiveToolsByName(ordinary);
			const { calls } = scriptStream();
			const warning = vi.spyOn(mode, "showWarning");
			const status = vi.spyOn(mode, "showStatus");
			void mode.getUserInput();
			const waiter = mode.onInputCallback;
			await submitCommand(`/${command}`);
			const state = command === "vibe" ? { enabled: true } : { enabled: true, workModeId: command };
			expect(session.getVibeModeState()).toEqual(state);
			if (command === "requirements" || command === "solution") {
				const worker = command === "requirements" ? "scan" : "scout";
				expect(status).toHaveBeenCalledWith(
					expect.stringMatching(new RegExp(`^/${command}\\b.*\\bread-only ${worker}\\b`)),
					{ kind: "state" },
				);
			}
			expect((await suggestion(command, prefix))?.description).toBe(`${label}: on`);
			const activeLabel = state.workModeId ? `/${state.workModeId}` : "/vibe";
			expect((await suggestion(other, `/${other}`))?.description).toBe(`/${other}: blocked by ${activeLabel}`);
			await term.waitFor(rows => showsMode(rows, command));
			if (command !== "vibe") expect(showsMode(term.screen(), "vibe")).toBe(false);
			expect(session.getActiveToolNames().toSorted()).toEqual(
				["read", "todo", ...VIBE_TOOL_NAMES, ...extraTools].toSorted(),
			);

			await submitCommand(`/${other} Must not run`);
			expect(warning).toHaveBeenCalledWith(`Exit /${command} first.`);
			expect(session.getVibeModeState()).toEqual(state);
			expect(mode.onInputCallback).toBe(waiter);

			await submitCommand(`/${command} Must not run either`);
			expect(session.getVibeModeState()).toBeUndefined();
			if (command !== "vibe") {
				expect(status).toHaveBeenCalledWith(`/${command} mode disabled.`, { kind: "state" });
			}
			expect(session.getActiveToolNames().toSorted()).toEqual(ordinary);
			expect((await suggestion(command, prefix))?.description).toBe(`${label}: off`);
			await term.waitFor(rows => !showsMode(rows, command));
			for (const tool of extraTools) expect(session.getToolByName(tool)).toBeUndefined();
			expect(mode.onInputCallback).toBe(waiter);
			expect(session.queuedMessageCount).toBe(0);
			expect(calls).toEqual([]);
		},
	);

	it.each(workModes)("sends the optional /$command task exactly once", async ({ command, extraTools }) => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const { calls } = scriptStream();
		const task = "Explore how access requests should work";
		await submitModeTask(h, command, task);

		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call!.tools.toSorted()).toEqual(["read", "todo", ...VIBE_TOOL_NAMES, ...extraTools].toSorted());
		expect(call!.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([
			[{ type: "text", text: task }],
		]);
	});

	async function verifyTeamWorkSurvives(veto: boolean) {
		const manager = new AsyncJobManager({});
		const sessionManager = SessionManager.create(h.dir, h.dir);
		let extensionRunner: ExtensionRunner | undefined;
		if (veto) {
			const runtime = new ExtensionRuntime();
			const extension = (await loadExtensionFromFactory(
				pi => {
					pi.on("session_before_switch", () => ({ cancel: true }));
				},
				h.dir,
				new EventBus(),
				runtime,
				"veto-replacement",
			))!;
			extensionRunner = new ExtensionRunner([extension], runtime, h.dir, sessionManager, h.modelRegistry);
		}
		const fixture = openMode(["read", "todo"], undefined, {
			ownedAsyncJobManager: manager,
			sessionManager,
			extensionRunner,
		});
		const { mode, session, term } = fixture;
		const release = Promise.withResolvers<void>();
		using _worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			const { signal } = options;
			const onAbort = () => release.resolve();
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				await release.promise;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			return finishedVibeRun(options);
		});
		try {
			await mode.init({ suppressWelcomeIntro: true });
			await session.sessionManager.ensureOnDisk();
			await mode.handleVibeModeCommand(undefined, undefined, "team");
			const parent = liveTeamParent(manager, session);
			const registry = VibeSessionRegistry.global();
			const { id, jobId } = await registry.spawn(parent, { cli: "fast", prompt: "Run the job" });
			await registry.send(parent, { session: id, message: "Verify the result" });

			if (veto) {
				const source = session.sessionFile!;
				for (const command of ["/new", "/delete"]) {
					const replacing = command === "/new" ? mode.handleNewCommand() : mode.handleDeleteCommand();
					if (command === "/delete") {
						await term.waitFor(rows => rows.some(row => row.includes("Delete current session?")), 1500);
						term.press("up");
						term.press("enter");
					}
					await replacing;
					expect(session.sessionFile).toBe(source);
					expect(await Bun.file(source).exists()).toBe(true);
					expect(mode.vibeModeEnabled).toBe(true);
					expect(manager.getJob(jobId)?.status).toBe("running");
					expect(registry.screens(parent)).toMatchObject([{ id, state: "running", queued: 1 }]);
				}
				return;
			}

			const waitForConfirmation = () => term.waitFor(rows => rows.some(row => row.includes("Exit /team?")), 1_500);
			const accidental = mode.handleVibeModeCommand(undefined, undefined, "team");
			await waitForConfirmation();
			term.press("enter");
			await accidental;
			expect(mode.vibeModeEnabled).toBe(true);
			expect(manager.getJob(jobId)?.status).toBe("running");
			expect(registry.screens(parent)).toMatchObject([{ id, queued: 1 }]);

			const intentional = mode.handleVibeModeCommand(undefined, undefined, "team");
			await waitForConfirmation();
			term.press("up");
			term.press("enter");
			await intentional;
			expect(mode.vibeModeEnabled).toBe(false);
			expect(manager.getJob(jobId)?.status).toBe("cancelled");
			expect(registry.screens(parent)).toMatchObject([{ id, queued: 0, state: "dead" }]);
		} finally {
			release.resolve();
			await close(fixture);
		}
	}

	it("keeps running and queued Team work on a vetoed /new or /delete", () => verifyTeamWorkSurvives(true));
	it("keeps running and queued Team work until the user explicitly confirms exit", () =>
		verifyTeamWorkSurvives(false));

	it.each([false, true])("starts a pending Team spawn only when exit is declined (confirm: %s)", async confirmed => {
		const manager = new AsyncJobManager({});
		const fixture = openMode(["read", "todo"], undefined, { ownedAsyncJobManager: manager });
		const { mode, session, term } = fixture;
		const allocationStarted = Promise.withResolvers<void>();
		const releaseAllocation = Promise.withResolvers<void>();
		const reserve = AgentOutputManager.prototype.reserve;
		let spawn: Promise<VibeSpawnOutcome> | undefined;
		using worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => finishedVibeRun(options));
		using _allocation = vi.spyOn(AgentOutputManager.prototype, "reserve").mockImplementation(async function (
			this: AgentOutputManager,
			...args
		) {
			allocationStarted.resolve();
			await releaseAllocation.promise;
			return reserve.apply(this, args);
		});
		try {
			await persistVibe(fixture, undefined, "team");
			const parent = liveTeamParent(manager, session);
			const registry = VibeSessionRegistry.global();
			const teardown = Promise.withResolvers<void>();
			const killAll = registry.killAll.bind(registry);
			using _termination = vi.spyOn(registry, "killAll").mockImplementationOnce(async (...args) => {
				teardown.resolve();
				return killAll(...args);
			});
			spawn = registry.spawn(parent, { cli: "fast", prompt: "Review the report export." });
			await Promise.race([
				allocationStarted.promise,
				spawn.then(() => {
					throw new Error("Team worker started before its allocation was released");
				}),
			]);

			const exiting = mode.handleVibeModeCommand(undefined, undefined, "team");
			try {
				await term.waitFor(rows => rows.some(row => row.includes("Exit /team?")), 1_500);
				if (confirmed) term.press("up");
				term.press("enter");
				if (confirmed) await Promise.race([teardown.promise, exiting]);
			} finally {
				releaseAllocation.resolve();
				await exiting;
			}
			if (confirmed) {
				await expect(spawn).rejects.toThrow("Team mode is exiting");
				expect(worker).not.toHaveBeenCalled();
				expect(mode.vibeModeEnabled).toBe(false);
				return;
			}
			expect(mode.vibeModeEnabled).toBe(true);
			const { id, jobId } = await spawn;
			expect((await registry.wait(parent, { sessions: [id] })).settled).toMatchObject([
				{ id, jobId, status: "completed" },
			]);
		} finally {
			releaseAllocation.resolve();
			try {
				await spawn?.catch(() => {});
			} finally {
				await close(fixture);
			}
		}
	});

	it("asks before exiting Team while a worker runs a task sent directly by the user", async () => {
		const manager = new AsyncJobManager({});
		const fixture = openMode(["read", "todo"], undefined, { ownedAsyncJobManager: manager });
		const { mode, session, term } = fixture;
		const workerSession = h.session;
		const { hung } = scriptStream(1);
		const agents = AgentRegistry.global();
		let unsubscribe: (() => void) | undefined;
		let continuation: Promise<void> | undefined;
		using _worker = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			agents.register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: session.getAgentId() ?? MAIN_AGENT_ID,
				parentSessionKey: options.parentSessionKey,
				sessionFile: path.resolve(options.artifactsDir!, `${options.id}.jsonl`),
				session: workerSession,
				status: "idle",
			});
			unsubscribe = agents.syncSessionStatus(options.id, workerSession);
			return finishedVibeRun(options);
		});
		try {
			await persistVibe(fixture, undefined, "team");
			const parent = liveTeamParent(manager, session);
			const registry = VibeSessionRegistry.global();
			const { id } = await registry.spawn(parent, { cli: "fast", prompt: "Initial task" });
			await registry.wait(parent, { sessions: [id], timeoutMs: 1_000 });
			continuation = submitCommand(`agent://${id} Continue the work`, mode);
			await hung;

			const waitForConfirmation = () => term.waitFor(rows => rows.some(row => row.includes("Exit /team?")), 1_500);
			const cancelled = mode.handleVibeModeCommand(undefined, undefined, "team");
			await waitForConfirmation();
			term.press("enter");
			await cancelled;
			expect(mode.vibeModeEnabled).toBe(true);
			expect(workerSession.isStreaming).toBe(true);

			const confirmed = mode.handleVibeModeCommand(undefined, undefined, "team");
			await waitForConfirmation();
			term.press("up");
			term.press("enter");
			await confirmed;
			expect(mode.vibeModeEnabled).toBe(false);
			expect(workerSession.isStreaming).toBe(false);
		} finally {
			unsubscribe?.();
			await workerSession.abort();
			await continuation;
			await close(fixture);
		}
	});

	it.each(workModes)(
		"restores /$command when switching to a saved session and exits with the same command",
		async ({ command, extraTools }) => {
			const target = openMode(["read", "todo"]);
			let file: string;
			if (command === "team") {
				await target.mode.init({ suppressWelcomeIntro: true });
				await target.session.setActiveToolsByName(["read", "todo"]);
				await target.mode.handleVibeModeCommand(undefined, undefined, command);
				file = target.session.sessionFile!;
				expect(await Bun.file(file).exists()).toBe(true);
				expect(target.session.sessionManager.getBranch().some(entry => entry.type === "message")).toBe(false);
			} else {
				file = await persistVibe(target, ["read", "todo"], command);
			}
			await close(target);
			await h.mode.init({ suppressWelcomeIntro: true });
			await h.mode.handleVibeModeCommand();
			const status = vi.spyOn(h.mode, "showStatus");

			expect(await h.session.switchSession(file)).toBe(true);
			expect(h.session.getVibeModeState()).toEqual({ enabled: true, workModeId: command });
			if (isDocumentWorkMode(command)) {
				const worker = command === "requirements" ? "scan" : "scout";
				expect(status).toHaveBeenCalledWith(
					expect.stringMatching(new RegExp(`^/${command}\\b.*\\bread-only ${worker}\\b`)),
					{ kind: "state" },
				);
			}
			await h.term.waitFor(rows => showsMode(rows, command));
			expect(showsMode(h.term.screen(), "vibe")).toBe(false);
			expect(h.session.getActiveToolNames().toSorted()).toEqual(
				["read", "todo", ...VIBE_TOOL_NAMES, ...extraTools].toSorted(),
			);
			expect(vibeEntryCount(h.session.sessionManager)).toBe(1);
			await h.mode.handleVibeModeCommand(undefined, undefined, command);
			expect(h.session.getVibeModeState()).toBeUndefined();
			expect(h.session.getActiveToolNames().toSorted()).toEqual(["read", "todo"]);
		},
	);
});
