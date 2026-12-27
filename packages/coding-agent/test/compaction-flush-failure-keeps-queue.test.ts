/**
 * Contract: when delivering the messages typed during compaction fails, the batch goes back to
 * the compaction queue and the messages that flush queued leave the session queue. Messages other
 * sources queued in the session (an extension's prompt, for example) stay queued whether they
 * arrived before the flush, while it was delivering, or after it finished; they are never
 * discarded with the failed batch.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, vi } from "bun:test";
import { Agent, AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type {
	PromptOptions,
	QueueAdmissionOptions,
	SteerOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { conversationPosition } from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { initTheme } from "../src/ui/theme/service";

const typed = (...texts: string[]): CompactionQueuedMessage[] => texts.map(text => ({ text, mode: "steer" }));
const fromExtension = (live: AgentSession) => live.sendUserMessage("from the extension", { deliverAs: "followUp" });

describe("flushCompactionQueue failure", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	let running: Promise<boolean> | undefined;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-compaction-flush-failure-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await session?.abort();
			await running?.catch(() => {});
			await session?.dispose();
		} finally {
			session = undefined;
			running = undefined;
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	/** A session whose first turn is still streaming (a 60 s mock delay the abort cancels). */
	async function startStreamingSession(): Promise<AgentSession> {
		const started = Promise.withResolvers<void>();
		const model = createMockModel({
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: model.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		});
		session = live;
		running = live.prompt("first task");
		await started.promise;
		return live;
	}

	function flushContext(
		live: AgentSession,
		queue: CompactionQueuedMessage[],
		showError: (message: string) => void = () => {},
		skillCommands = new Map<string, Skill>(),
	) {
		return createInteractiveModeContext({
			session: live,
			compactionQueuedMessages: [...queue],
			skillCommands,
			fileSlashCommands: new Set<string>(),
			isKnownSlashCommand: () => false,
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			showError,
		});
	}

	/** Inject a delay or failure before delivery without changing either admission overload. */
	function beforeSteer(live: AgentSession, before: () => Promise<void>) {
		const steer = live.steer.bind(live);
		function intercepted(
			text: string,
			images: ImageContent[] | undefined,
			options: SteerOptions & QueueAdmissionOptions,
		): Promise<boolean>;
		function intercepted(text: string, images?: ImageContent[], options?: SteerOptions): Promise<void>;
		async function intercepted(
			text: string,
			images?: ImageContent[],
			options?: SteerOptions | (SteerOptions & QueueAdmissionOptions),
		): Promise<boolean | void> {
			await before();
			if (options && "reportAdmission" in options) return steer(text, images, options);
			return steer(text, images, options);
		}
		vi.spyOn(live, "steer").mockImplementation(intercepted);
	}

	/** The `n`th steer throws; the others deliver after running `before`. */
	function failNthSteer(live: AgentSession, n: number, before?: () => Promise<void>) {
		let steers = 0;
		beforeSteer(live, async () => {
			if (++steers === n) throw new Error("delivery failed");
			await before?.();
		});
	}

	function failPrompt(live: AgentSession) {
		vi.spyOn(live, "prompt").mockImplementation(async () => {
			throw new Error("No API key found");
		});
	}

	/** Steers block until `release` resolves, then deliver. */
	function gateSteer(live: AgentSession) {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		beforeSteer(live, async () => {
			started.resolve();
			await release.promise;
		});
		return { started: started.promise, release: () => release.resolve() };
	}

	function expectQueues(live: AgentSession, steering: string[], followUp: string[]) {
		expect(live.getQueuedMessages()).toMatchObject({ steering, followUp });
	}

	it.each([
		["queued before the flush", false],
		["queued while the flush was delivering", true],
	])("keeps an extension prompt %s when a later delivery fails", async (_label, during) => {
		const live = await startStreamingSession();
		if (!during) await fromExtension(live);
		failNthSteer(live, 2, during ? () => fromExtension(live) : undefined);
		const queue = typed("typed one", "typed two");
		const ctx = flushContext(live, queue);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });

		// The failed batch is held for retry; the flush takes back only what it queued itself.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		expectQueues(live, [], ["from the extension"]);
	});

	it("returns the literal /goal-queue body to the editor if its replay loses the session", async () => {
		const live = await startStreamingSession();
		const literal = "/goal-queue keep this ordinary follow-up";
		const queue = typed(literal);
		const ctx = flushContext(live, queue);
		ctx.sessionManager = live.sessionManager;
		ctx.compactionQueueOrigin = conversationPosition(live.sessionManager);
		ctx.isKnownSlashCommand = text => text.startsWith("/goal-queue");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// A literal replay queues straight onto the session queue (no slash-command replay),
		// so gate the delivery there to switch sessions mid-flush.
		const sendUserMessage = live.sendUserMessage.bind(live);
		vi.spyOn(live, "sendUserMessage").mockImplementation(async (content, options) => {
			entered.resolve();
			await release.promise;
			return sendUserMessage(content, options);
		});
		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });
		await entered.promise;
		try {
			expect(await live.newSession()).toBe(true);
		} finally {
			release.resolve();
			await flushing;
		}

		expect(ctx.restoreCompactionQueueToEditor).toHaveBeenCalledWith(undefined, queue);
		expectQueues(live, [], []);
	});

	it("keeps messages queued after the flush returned when its first prompt fails later", async () => {
		const live = await startStreamingSession();
		// The first typed prompt is fire-and-forget; its setup fails only after the flush returns.
		const setupFails = Promise.withResolvers<void>();
		const prompted = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async () => {
			prompted.resolve();
			await setupFails.promise;
			throw new Error("No API key found");
		});
		const queue = typed("typed first", "typed second");
		// The restore reports the failure last, once the queues are settled.
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => reported.resolve());

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await prompted.promise;
		expect(live.getQueuedMessages().steering).toEqual(["typed second"]);

		await live.sendUserMessage("queued afterwards", { deliverAs: "followUp" });
		setupFails.resolve();
		await reported.promise;
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		// The flush took back its own delivered message, not the one queued after it.
		expectQueues(live, [], ["queued afterwards"]);
	});

	it("stops delivering and takes back the rest when the first prompt fails mid-delivery", async () => {
		const live = await startStreamingSession();
		failPrompt(live);
		const gate = gateSteer(live);
		const queue = typed("typed first", "typed second", "typed third");
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => reported.resolve());

		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await gate.started;
		await reported.promise;
		// An extension queues its own prompt in the window before the rest delivery finishes.
		await fromExtension(live);
		gate.release();
		await flushing;

		// The batch is back in the compaction queue once, and none of it stays in the session queue.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		expectQueues(live, [], ["from the extension"]);
	});

	it("does not send an already-sent first prompt again when a later message fails", async () => {
		const live = await startStreamingSession();
		// The first typed prompt is queued into the running turn; only then does the next message fail.
		vi.spyOn(live, "steer").mockImplementation(async () => {
			while (!live.getQueuedMessages().steering.includes("typed first")) await Bun.sleep(1);
			throw new Error("delivery failed");
		});
		const queue = typed("typed first", "typed second");
		const ctx = flushContext(live, queue);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });

		expect(live.getQueuedMessages().steering).toEqual(["typed first"]);
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);
	});

	it("puts the first prompt back when it fails after a later message's failure left it out", async () => {
		const live = await startStreamingSession();
		const setupFails = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptAdmitted?.();
			await setupFails.promise;
			throw new Error("No API key found");
		});
		failNthSteer(live, 1);
		const queue = typed("typed first", "typed second");
		let reports = 0;
		const secondReport = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => {
			if (++reports === 2) secondReport.resolve();
		});

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);

		setupFails.resolve();
		await secondReport.promise;
		// Nothing is lost: the failed first prompt returns ahead of the message after it.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
	});

	it("puts a skill first prompt back when the session drops it after a later message's failure left it out", async () => {
		const live = await startStreamingSession();
		const skillPath = tempDir.join("ship.md");
		await Bun.write(skillPath, "---\nname: ship\n---\nShip it.\n");
		const skills = new Map<string, Skill>([
			[
				"skill:ship",
				{ name: "ship", description: "", filePath: skillPath, baseDir: tempDir.path(), source: "test" },
			],
		]);
		// The skill prompt is admitted, then dropped before it is sent (as a usage preflight or cost
		// cap denial does): it resolves `false` instead of rejecting.
		const dropped = Promise.withResolvers<void>();
		const promptCustomMessage = vi
			.spyOn(live, "promptCustomMessage")
			.mockImplementation(async (_message, options) => {
				options?.onPromptAdmitted?.();
				await dropped.promise;
				return false;
			});
		failNthSteer(live, 1);
		const queue = typed("/skill:ship now", "typed second");
		const ctx = flushContext(live, queue, undefined, skills);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);

		dropped.resolve();
		// The flush reacts to the dispatch result before this await resumes.
		await promptCustomMessage.mock.results[0]?.value;
		expect(ctx.compactionQueuedMessages).toEqual(queue);
	});
});

// While the agent streams, a flush must deliver through the session steer/follow-up
// queues (which Alt+Up and the post-stream drain consult) instead of stranding a
// busy-rejected message in compactionQueuedMessages, and its local-submission
// bookkeeping must be undone whenever delivery rejects.
describe("flushCompactionQueue delivery against a streaming session", () => {
	beforeAll(() => {
		initTheme();
	});

	const fail = () =>
		mock(async () => {
			throw new Error("delivery failed");
		});

	function makeFakeFlushContext(text: string, mode: CompactionQueuedMessage["mode"] = "steer") {
		type QueuedUser = AgentMessage & { role: "user"; content: string };
		const steering: QueuedUser[] = [];
		const followUp: QueuedUser[] = [];
		const enqueue = (queue: QueuedUser[], content: string, options?: SteerOptions) => {
			const message: QueuedUser = { role: "user", content, attribution: "user", timestamp: Date.now() };
			queue.push(message);
			options?.onPromptQueued?.([message]);
		};
		const queueInput = (queue: QueuedUser[]) =>
			mock(
				async (text: string, _images?: ImageContent[], options?: SteerOptions & Partial<QueueAdmissionOptions>) => {
					if (options?.reportAdmission && options.isStillCurrent?.() === false) return false;
					enqueue(queue, text, options);
					return options?.reportAdmission ? true : undefined;
				},
			);
		const session = {
			isStreaming: true,
			isCompacting: false,
			extensionRunner: undefined,
			customCommands: [],
			getQueuedMessages: () => ({
				steering: steering.map(entry => entry.content),
				followUp: followUp.map(entry => entry.content),
			}),
			dropQueuedMessages: (messages: Iterable<object>) => {
				const dropped = new Set(messages);
				for (const queue of [steering, followUp]) {
					queue.splice(0, queue.length, ...queue.filter(entry => !dropped.has(entry)));
				}
			},
			// Mirrors the real session: busy without streamingBehavior throws AgentBusyError.
			prompt: mock(async (text: string, options?: PromptOptions) => {
				if (!options?.streamingBehavior) throw new AgentBusyError();
				enqueue(options.streamingBehavior === "followUp" ? followUp : steering, text, options);
				options.onPromptAdmitted?.();
				return true;
			}),
			steer: queueInput(steering),
			followUp: queueInput(followUp),
		};
		const signatures = new Set<string>();
		const ctx = {
			session,
			compactionQueuedMessages: [{ text, mode }],
			pendingMessagesContainer: { clear: () => {}, addChild: () => {}, removeChild: () => {} },
			editor: { addToHistory: () => {}, setText: () => {}, getText: () => "" },
			keybindings: { getKeys: () => ["alt+up"] },
			fileSlashCommands: new Set<string>(),
			locallySubmittedUserSignatures: signatures,
			isKnownSlashCommand: (t: string) => t.startsWith("/"),
			recordLocalSubmission(t: string, imageCount = 0) {
				const sig = `${t}\u0000${imageCount}`;
				signatures.add(sig);
				return () => signatures.delete(sig);
			},
			async withLocalSubmission<T>(t: string, fn: () => Promise<T>): Promise<T> {
				const dispose = ctx.recordLocalSubmission(t);
				try {
					return await fn();
				} catch (err) {
					dispose();
					throw err;
				}
			},
			updatePendingMessagesDisplay: () => {},
			showError: () => {},
			showStatus: () => {},
		};
		const flush = async (willRetry: boolean) => {
			await new UiHelpers(ctx as unknown as InteractiveModeContext).flushCompactionQueue({ willRetry });
			// Let the fire-and-forget prompt's .catch run.
			await Bun.sleep(0);
		};
		return { ctx, session, steering, signed: () => signatures.has(`${text}\u00000`), flush };
	}

	it("AgentBusyError on flush leaves the steer message in the session queue (submittable on next turn)", async () => {
		const { ctx, steering, flush } = makeFakeFlushContext("address review feedback");
		await flush(false);
		// Alt+Up and the post-stream drain consult the steering queue; it must not stay stranded.
		expect(steering.map(entry => entry.content)).toEqual(["address review feedback"]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("marks flushed compaction messages as local submissions before delivery", async () => {
		const { session, signed, flush } = makeFakeFlushContext("draft-safe queued message");
		session.isStreaming = false;
		session.prompt = mock(async () => true);
		await flush(false);
		expect(signed()).toBe(true);
	});

	it("removes the local-submission signature when willRetry delivery rejects", async () => {
		const { ctx, session, signed, flush } = makeFakeFlushContext("willRetry boom", "followUp");
		session.followUp = fail();
		await flush(true);
		expect(signed()).toBe(false);
		expect(ctx.compactionQueuedMessages).toEqual([{ text: "willRetry boom", mode: "followUp" }]);
	});

	it("removes the local-submission signature when the fire-and-forget firstPrompt rejects", async () => {
		const { session, signed, flush } = makeFakeFlushContext("fire and forget");
		session.prompt = fail();
		await flush(false);
		expect(signed()).toBe(false);
	});
});
