#!/usr/bin/env bun

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { startNumberedRoomService } from "../../packages/coding-agent/test/collab/helpers/numbered-room-service";

const occupied = "007-acceptance";
const missing = "absent-acceptance";
const exitRoom = "exit-acceptance";
const childReady = "numbered-room host is ready";

async function deadline<T>(operation: Promise<T>, description: string): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), 5_000);
	try {
		return await Promise.race([operation, promise]);
	} finally {
		clearTimeout(timer);
	}
}

// Always run the remaining teardown steps, but keep the scenario's failure
// first when teardown fails too.
async function runSteps(description: string, ...steps: (() => unknown)[]): Promise<void> {
	const failures: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, description, { cause: failures[0] });
}

function textOf(message: AgentMessage | undefined): string {
	if (!message || !("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

function selfCommand(...args: string[]): string[] {
	const compiled = /\$bunfs|~BUN|%7EBUN/.test(import.meta.url);
	return [process.execPath, ...(compiled ? [] : [import.meta.path]), ...args];
}

// Load production modules only after entering the temporary profile, including
// native add-on extraction when running a compiled probe.
async function loadClients() {
	const [
		{ Agent },
		{ createMockModel },
		{ CollabController },
		{ Settings },
		{ ModelRegistry },
		{ AgentSession },
		{ AuthStorage, SqliteAuthCredentialStore },
		{ convertToLlm },
		{ SessionManager },
		{ InputController },
		{ SelectorController },
		{ AppFrame },
		{ Database },
	] = await Promise.all([
		import("@oh-my-pi/pi-agent-core"),
		import("@oh-my-pi/pi-ai/providers/mock"),
		import("@oh-my-pi/pi-coding-agent/collab/controller"),
		import("@oh-my-pi/pi-coding-agent/config/settings"),
		import("@oh-my-pi/pi-coding-agent/config/model-registry"),
		import("@oh-my-pi/pi-coding-agent/session/agent-session"),
		import("@oh-my-pi/pi-coding-agent/session/auth-storage"),
		import("@oh-my-pi/pi-coding-agent/session/messages"),
		import("@oh-my-pi/pi-coding-agent/session/session-manager"),
		import("@oh-my-pi/pi-coding-agent/modes/controllers/input-controller"),
		import("@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller"),
		import("../../packages/coding-agent/src/modes/interactive/frame"),
		import("bun:sqlite"),
	]);
	await Settings.init({ inMemory: true });

	return async function createClient(name: string, root: string, hosting = false) {
		const cwd = join(root, name);
		await mkdir(cwd, { recursive: true });
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const mock = createMockModel({
			id: `numbered-room-${name}`,
			provider: "openai",
			handler: request => ({
				content: [`${name} answered: ${textOf(request.messages.findLast(message => message.role === "user"))}`],
			}),
		});
		// Collab serializes session model metadata into its welcome and state frames.
		// The mock's call recorder holds stream options that reference the model.
		const model: Model = {
			id: mock.id,
			name: mock.name,
			api: mock.api,
			provider: mock.provider,
			baseUrl: mock.baseUrl,
			reasoning: mock.reasoning,
			input: mock.input,
			cost: mock.cost,
			contextWindow: mock.contextWindow,
			maxTokens: mock.maxTokens,
			identity: mock.identity,
		};
		// The real AgentSession preflight resolves credentials through the registry.
		// This runtime-only marker is used with the in-process mock stream, never on the network.
		if (hosting) auth.keys.setRuntime(mock.provider, "acceptance-in-process-stream");
		const modelRegistry = new ModelRegistry(auth);
		const settings = Settings.isolated({
			"collab.autoStart": "off",
			"collab.displayName": name,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		const manager = SessionManager.create(cwd, join(cwd, "sessions"));
		const original = { role: "user" as const, content: `${name} original conversation`, timestamp: Date.now() };
		manager.appendMessage(original);
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Numbered room acceptance"],
				messages: [original],
				tools: [],
			},
			convertToLlm,
			getApiKey: model => (hosting ? modelRegistry.getApiKey(model) : undefined),
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry,
			settings,
			memoryEnabled: false,
			disableExtensionDiscovery: true,
			disableModelFallback: true,
		});
		const originalId = manager.getSessionId();
		const errors: string[] = [];
		const statuses: string[] = [];
		const visibleReplies = new Set<string>();
		const changed = new Set<() => void>();
		let host: CollabHost | undefined;
		let guest: CollabGuestLink | undefined;
		let turns = 0;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start") turns++;
		});
		function notify() {
			for (const listener of changed) listener();
		}
		async function observe(predicate: () => boolean, description: string) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = () => {
				if (errors.length > 0) reject(new Error(`${name}: ${errors.join("; ")}`));
				else if (predicate()) resolve();
			};
			changed.add(check);
			try {
				check();
				await deadline(promise, `${name}: ${description}`);
			} finally {
				changed.delete(check);
			}
		}
		const { composer } = new AppFrame({ version: "acceptance", shape: "box", quiet: true });
		const noop = () => {};

		const dispatch = async (
			event: Parameters<InteractiveModeContext["eventController"]["dispatchSessionEvent"]>[0],
		) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				visibleReplies.add(textOf(event.message));
				notify();
			}
		};
		// Only the terminal presentation is adapted. Submit through the production
		// InputController and built-in slash registry; the guest replica and both
		// the local and remote AgentSessions perform their real I/O and transitions.
		const ctx = {
			composer,
			settings,
			session,
			sessionManager: manager,
			// Fork submissions capture this signal in their origin; a fixture has
			// no dialog to dismiss, so it stays unaborted for the whole run.
			dialogSignal: new AbortController().signal,
			skillCommands: new Map(),
			fileSlashCommands: new Map(),
			get collabHost() {
				return host;
			},
			set collabHost(value: CollabHost | undefined) {
				host = value;
				notify();
			},
			get collabGuest() {
				return guest;
			},
			setCollabGuest(value: CollabGuestLink | undefined) {
				guest = value;
				notify();
			},
			get collabController(): InstanceType<typeof CollabController> {
				return controller;
			},
			showStatus(text: string) {
				statuses.push(text);
			},
			showWarning(text: string) {
				statuses.push(text);
			},
			showError(text: string) {
				errors.push(text);
				notify();
			},
			statusLine: {
				facts: () => ({ context: { tokens: 0, window: 0 } }),
				setCollabStatus: noop,
				markActivityStart: noop,
				markActivityEnd: noop,
				refresh: noop,
				resetActiveTime: noop,
			},
			pendingTools: new Map(),
			eventController: {
				dispatchSessionEvent: dispatch,
				dispatchMainEvent: dispatch,
				reconcileMainRun: noop,
				reconcileHostViewActivity: async () => {},
				resetMainRun: noop,
				resetTranscriptAnchors: noop,
				takeDisplaceableComponents: () => [],
			},
			async handleResumeSession(...args: Parameters<InteractiveModeContext["handleResumeSession"]>): Promise<void> {
				await selector.handleResumeSession(...args);
			},
			prepareSessionSwitch: noop,
			unfocusSession: async () => {},
			applyCwdChange(newCwd: string) {
				throw new Error(`${name}: same-project resume tried to change cwd to ${newCwd}`);
			},
			updateEditorBorderColor: noop,
			renderInitialMessages: noop,
			reloadTodos: noop,
			clearTransientSessionUi: noop,
			compactionQueuedMessages: [],
			restoreCompactionQueueToEditor: noop,
			resetObserverRegistry: noop,
			updatePendingMessagesDisplay: noop,
			syncRunningSubagentBadge: noop,
			ensureWorkingRow: noop,
			clearWorking: noop,
			isGuidedGoalInterviewActive: () => false,
		};
		const interactive = ctx as unknown as InteractiveModeContext;
		const selector = new SelectorController(interactive);
		const controller = new CollabController(interactive);
		controller.startupComplete();
		new InputController(interactive).setupEditorSubmitHandler();
		const submit = async (text: string) => {
			await composer.onSubmit!(text);
		};
		await manager.ensureOnDisk();
		const originalFile = manager.getSessionFile();
		assert(originalFile, `${name} must have a restorable original file`);
		if (!hosting) manager.onEntryAppended = notify;

		const restored = () => {
			assert.equal(guest, undefined, `${name} still owns a guest link`);
			assert.deepEqual(errors, []);
			assert.equal(manager.getSessionId(), originalId, `${name} did not regain the original session`);
			assert.equal(manager.getSessionFile(), originalFile);
			assert.deepEqual(session.messages.map(textOf), [original.content]);
			assert.equal(turns, 0, `${name} ran the local agent`);
			assert.equal(mock.calls.length, 0, `${name} invoked local inference`);
		};
		return {
			name,
			manager,
			session,
			controller,
			submit,
			errors,
			statuses,
			mock,
			restored,
			get guest() {
				return guest;
			},
			waitForLocal: () => observe(() => guest === undefined, "guest did not return to the local session"),
			waitForHostStop: () => observe(() => ctx.collabHost === undefined, "host did not tear down"),
			waitForReply: (matches: (text: string) => boolean, prompt: string) =>
				observe(() => [...visibleReplies].some(matches), `reply not rendered for: ${prompt}`),
			waitForEntry: (id: string) => observe(() => manager.getEntry(id) !== undefined, `entry not replicated: ${id}`),
			async dispose() {
				const reason = "numbered-room acceptance cleanup";
				await runSteps(
					`${name}: client cleanup failed`,
					() => controller.shutdown(reason),
					() => guest?.leave(reason),
					unsubscribe,
					() => session.dispose(),
					() => auth.close(),
				);
			},
		};
	};
}

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof loadClients>>>>;

async function openRoom(host: Client, room: string) {
	await host.submit(`/collab2 ${room}`);
	const stage = `${host.name}: opening ${room}`;
	assert.deepEqual(host.errors, [], stage);
	assert.equal(host.statuses.at(-1), "Collab2 room opened", stage);
	assert(host.controller.host?.relayConnected, stage);
}

async function joinRoom(guest: Client, room: string, hostId: string) {
	const originalId = guest.manager.getSessionId();
	await guest.submit(`/collab2 join ${room}`);
	const stage = `${guest.name}: joining ${room}`;
	assert.deepEqual(guest.errors, [], stage);
	assert.equal(guest.statuses.at(-1), "Joined collab session", stage);
	assert.equal(guest.guest?.readOnly, false, stage);
	assert.notEqual(guest.manager.getSessionId(), originalId, stage);
	assert.notEqual(guest.manager.getSessionId(), hostId, stage);
	assert.equal(guest.manager.getHeader()?.parentSession, hostId, stage);
}

async function rejected(client: Client, command: string, reason: RegExp) {
	const errors = client.errors.length;
	await client.submit(command);
	assert.equal(client.errors.length, errors + 1, `expected rejection of ${command}`);
	assert.match(client.errors.pop()!, reason, command);
	assert.equal(client.guest, undefined, command);
	assert.equal(client.controller.host, undefined, command);
}

async function readChildReady(stdout: ReadableStream<Uint8Array>): Promise<void> {
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let output = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`Host process exited before opening its room: ${output}`);
			output += decoder.decode(value, { stream: true });
			if (output.split(/\r?\n/).includes(childReady)) return;
		}
	} finally {
		reader.releaseLock();
	}
}

function enterProfile(root: string): void {
	Object.assign(process.env, {
		OMP_OFFLINE: "0",
		OMP_CONFIG_ROOT: join(root, "config"),
		OMP_PROFILE: "numbered-room-acceptance",
		PI_NATIVES_DIR: join(root, "natives"),
		HOME: root,
		USERPROFILE: root,
		LOCALAPPDATA: join(root, "appdata-local"),
		APPDATA: join(root, "appdata"),
		XDG_CONFIG_HOME: join(root, "xdg-config"),
		XDG_CACHE_HOME: join(root, "xdg-cache"),
		XDG_DATA_HOME: join(root, "xdg-data"),
		XDG_STATE_HOME: join(root, "xdg-state"),
	});
}

async function accept(root: string): Promise<void> {
	const relay = startNumberedRoomService();
	const clients: Client[] = [];
	let stage = "client setup";
	async function runScenarios() {
		const createClient = await loadClients();
		const client = async (name: string, hosting?: boolean) => {
			const participant = await createClient(name, root, hosting);
			clients.push(participant);
			return participant;
		};
		const host = await client("host", true);
		const first = await client("first-guest");
		const second = await client("second-guest");
		const guests = [first, second];
		const newcomer = await client("newcomer");
		const hostId = host.manager.getSessionId();
		stage = `open and reject invalid, absent (${missing}), or occupied (${occupied}) room requests`;
		await openRoom(host, occupied);
		for (const args of ["", "join", "stop extra", "bad/number", `join ${occupied} extra`]) {
			await rejected(newcomer, `/collab2 ${args}`, /Usage: \/collab2/);
			newcomer.restored();
		}
		await rejected(newcomer, `/collab2 join ${missing}`, /room is unavailable/);
		await rejected(newcomer, `/collab2 ${occupied}`, /already in use/);
		newcomer.restored();

		// A conflict and bad arguments must not replace the original room. The
		// guests each resume a distinct replica with the real host as its parent.
		stage = `join two write-capable guests to ${occupied}`;
		await joinRoom(first, occupied, hostId);
		await joinRoom(second, occupied, hostId);
		assert.notEqual(first.manager.getSessionId(), second.manager.getSessionId());
		for (const guest of guests) {
			assert.deepEqual(guest.session.messages.map(textOf), ["host original conversation"]);
		}
		assert.deepEqual(
			second.guest?.state?.participants.map(({ name, role }) => ({ name, role })),
			[
				{ name: "host", role: "host" },
				{ name: first.name, role: "guest" },
				{ name: second.name, role: "guest" },
			],
		);

		async function follows(prompt: string, guests: Client[]) {
			const matches = (text: string) => text.startsWith("host answered: ") && text.includes(prompt);
			await Promise.all(guests.map(guest => guest.waitForReply(matches, prompt)));
			await host.session.waitForIdle();
			const entry = host.manager
				.snapshotForReplication()
				.entries.find(
					entry =>
						entry.type === "message" && entry.message.role === "assistant" && matches(textOf(entry.message)),
				);
			assert(entry?.type === "message", `host did not persist a reply to: ${prompt}`);
			for (const guest of guests) {
				await guest.waitForEntry(entry.id);
				const replica = guest.manager.getEntry(entry.id);
				assert(replica?.type === "message", `${guest.name} did not replicate the host entry`);
				assert.equal(textOf(replica.message), textOf(entry.message));
				assert.deepEqual(guest.errors, []);
			}
		}

		stage = `route host and guest prompts through ${occupied}`;
		assert(await host.session.prompt("Host live message"));
		await follows("Host live message", guests);
		assert.equal(host.mock.calls.length, 1);
		for (const guest of guests) {
			const prompt = `Prompt from ${guest.name}`;
			const callsBefore = host.mock.calls.length;
			await guest.submit(prompt);
			await follows(prompt, guests);
			assert.equal(host.mock.calls.length, callsBefore + 1, `expected one host model call for: ${prompt}`);
			const received = host.mock.calls.at(-1)?.context.messages.findLast(message => message.role === "user");
			assert(textOf(received).includes(prompt), `host model did not receive: ${prompt}`);
		}
		stage = `leave ${occupied} and keep the second guest connected`;
		const secondLink = second.guest;
		await first.submit("/leave");
		first.restored();
		assert.equal(second.guest, secondLink, "the other guest must remain connected to the same room");
		assert(await host.session.prompt("Live after first guest left"));
		await follows("Live after first guest left", [second]);
		first.restored();

		const { NumberedRoomClient } = await import("@oh-my-pi/pi-coding-agent/collab/numbered-room");
		const registry = new NumberedRoomClient();
		const rejectOldRoom = async (guest: Client, room: string) => {
			await guest.waitForLocal();
			guest.restored();
			// Lookup alone must reject; a failed WebSocket join can show the same error.
			await assert.rejects(
				registry.lookup(room, new AbortController().signal),
				{ message: "Collab2 room is unavailable" },
				`registry still resolves the closed room ${room}`,
			);
			await rejected(newcomer, `/collab2 join ${room}`, /room is unavailable/);
			newcomer.restored();
		};
		stage = `stop ${occupied} and revoke its number`;
		await host.submit("/collab2 stop");
		assert.equal(host.statuses.at(-1), "Collab2 room stopped");
		assert.equal(host.controller.host, undefined);
		await rejectOldRoom(second, occupied);

		const switchRoom = "switch-acceptance";
		stage = `join ${switchRoom}, switch the host session, and revoke the old number`;
		await openRoom(host, switchRoom);
		await joinRoom(first, switchRoom, hostId);
		assert(await host.session.newSession());
		assert.notEqual(host.manager.getSessionId(), hostId);
		await host.controller.idle();
		assert.equal(host.controller.host, undefined);
		await rejectOldRoom(first, switchRoom);

		const networkRoom = "network-acceptance";
		stage = `join ${networkRoom}, drop the host transport, and revoke the number`;
		await openRoom(host, networkRoom);
		await joinRoom(first, networkRoom, host.manager.getSessionId());
		relay.dropHost(networkRoom);
		await host.waitForHostStop();
		assert.equal(host.controller.host, undefined);
		await rejectOldRoom(first, networkRoom);

		// Kill a separate process, not a synthetic client or the controller's
		// graceful shutdown. Keep HTTP and the other clients alive throughout.
		stage = `join ${exitRoom}, kill the host process, and revoke the number`;
		const childRoot = join(root, "separate-process");
		await mkdir(childRoot);
		const child = Bun.spawn(selfCommand("--host-child", childRoot), {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		await runSteps(
			"host process scenario and cleanup failed",
			async () => {
				await deadline(readChildReady(child.stdout), "separate host did not become ready");
				await first.submit(`/collab2 join ${exitRoom}`);
				assert.deepEqual(first.errors, []);
				assert.equal(first.guest?.readOnly, false);
				assert.deepEqual(first.session.messages.map(textOf), ["child-host original conversation"]);
				child.kill("SIGKILL");
				assert.notEqual(await deadline(child.exited, "host process did not exit"), 0);
				await rejectOldRoom(first, exitRoom);
			},
			async () => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await deadline(child.exited, "cleanup could not reap host process");
			},
		);
	}
	await runSteps(
		"numbered-room scenarios and cleanup failed",
		async () => {
			try {
				await runScenarios();
			} catch (cause) {
				throw new Error(`Numbered-room scenario failed: ${stage}`, { cause });
			}
		},
		() => runSteps("numbered-room clients failed to close", ...clients.map(client => () => client.dispose())),
		() => relay.stop(),
	);
}

const [mode, argument] = process.argv.slice(2);
if (mode === "--host-child") {
	assert(argument, "host child needs its temporary root");
	const root = argument;
	enterProfile(root);
	const createClient = await loadClients();
	const host = await createClient("child-host", root, true);
	await runSteps(
		"separate host and cleanup failed",
		async () => {
			await openRoom(host, exitRoom);
			console.log(childReady);
			// The parent's pipe lets an orphan cleanly quit if the probe itself dies.
			for await (const _ of Bun.stdin.stream()) {
				// No commands are read through this lifetime pipe.
			}
		},
		() => host.dispose(),
	);
} else if (mode === "--acceptance-child") {
	assert(argument, "acceptance child needs its temporary root");
	enterProfile(argument);
	await accept(argument);
} else {
	const root = await mkdtemp(join(tmpdir(), "omp-numbered-room-"));
	await runSteps(
		"numbered-room probe and profile cleanup failed",
		async () => {
			// The child may load a native DLL from this root. Wait for its exit
			// before deleting the root, including on Windows.
			const child = Bun.spawn(selfCommand("--acceptance-child", root), {
				stdin: "ignore",
				stdout: "inherit",
				stderr: "inherit",
				timeout: 35_000,
				killSignal: "SIGKILL",
			});
			assert.equal(await child.exited, 0, "numbered-room acceptance child failed");
		},
		() => rm(root, { recursive: true, force: true }),
	);
	console.log("Numbered-room loopback acceptance passed (not production deployment verification)");
}
