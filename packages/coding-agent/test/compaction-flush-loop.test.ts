import { beforeAll, describe, expect, mock, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

const tick = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

function makeCtx(
	initialQueue: CompactionQueuedMessage[],
	loopPrompt?: string,
	promptBehavior: "forward" | "consume" | "throw" = "consume",
) {
	let currentLoopPrompt = loopPrompt;
	const pauseLoop = mock(() => {
		currentLoopPrompt = undefined;
	});
	// Mirror AgentSession.prompt: a void custom command is consumed locally (false) instead of starting a turn.
	const prompt = mock(async (text: string): Promise<boolean> => {
		if (promptBehavior === "throw") throw new Error("attachment too large");
		return promptBehavior === "forward" || text !== "/void-cmd";
	});
	const ctx = {
		session: {
			customCommands: [],
			prompt,
			promptCustomMessage: mock(async () => true),
			dropQueuedMessages: () => {},
		},
		composer: { setText: () => {} },
		compactionQueuedMessages: [...initialQueue],
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text === "/void-cmd",
		recordLocalSubmission: () => () => {},
		withLocalSubmission: async (_text: string, fn: () => Promise<unknown>) => fn(),
		updatePendingMessagesDisplay: mock(() => {}),
		showError: mock((_msg: string) => {}),
		showStatus: mock((_msg: string) => {}),
		get loopPrompt() {
			return currentLoopPrompt;
		},
		set loopPrompt(value: string | undefined) {
			currentLoopPrompt = value;
		},
		pauseLoop,
	} as unknown as InteractiveModeContext;
	const flush = () => new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
	return { ctx, prompt, pauseLoop, flush, getLoopPrompt: () => currentLoopPrompt };
}

function makeBuiltinCtx(queue: CompactionQueuedMessage[]) {
	const { ctx } = makeCtx(queue);
	const helpers = new UiHelpers(ctx);
	ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
	let sessionId = "previous";
	const returned: CompactionQueuedMessage[] = [];
	Object.assign(ctx, {
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [{ id: "origin" }],
			getLeafId: () => "origin",
		},
		compactionQueueOrigin: { sessionId, leafId: "origin" },
		restoreCompactionQueueToEditor(_status?: string, detached?: readonly CompactionQueuedMessage[]) {
			returned.push(...(detached ?? ctx.compactionQueuedMessages));
		},
	});
	ctx.handleNewCommand = async () => {
		sessionId = "new";
	};
	const requests: Array<{ sessionId: string; text: string }> = [];
	ctx.session.prompt = mock(async text => {
		requests.push({ sessionId, text });
		return true;
	});
	return { ctx, helpers, requests, returned, sessionId: () => sessionId };
}

describe("queued builtins", () => {
	test("queued /new returns the remaining input instead of sending it in the new session", async () => {
		const remaining = { text: "work in the original session", mode: "steer" } as const;
		const { helpers, requests, returned, sessionId } = makeBuiltinCtx([
			{ text: "/new", mode: "followUp" },
			remaining,
		]);
		await helpers.flushCompactionQueue({ willRetry: false });
		await tick();
		expect(sessionId()).toBe("new");
		expect(requests).toEqual([]);
		expect(returned).toEqual([remaining]);
	});

	test("a queued builtin without a following prompt runs locally", async () => {
		const { helpers, requests, sessionId } = makeBuiltinCtx([{ text: "/new", mode: "followUp" }]);
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(sessionId()).toBe("new");
		expect(requests).toEqual([]);
	});

	test("a queued builtin's inline prompt starts a turn without sending the slash text", async () => {
		const { ctx, helpers, requests } = makeBuiltinCtx([{ text: "/loop 2 investigate", mode: "followUp" }]);
		ctx.handleLoopCommand = async () => "investigate";
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(requests.map(r => r.text)).toEqual(["investigate"]);
	});

	test("forwards another builtin's inline prompt even if the LoopN cycle changes during its handler", async () => {
		let cycle = ["old objective"];
		const { ctx, helpers, requests } = makeBuiltinCtx([{ text: "/loop 2 investigate", mode: "followUp" }]);
		Object.defineProperty(ctx, "loopNCycle", { get: () => cycle });
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		ctx.handleLoopCommand = async () => {
			started.resolve();
			return finish.promise;
		};
		const flush = helpers.flushCompactionQueue({ willRetry: false });
		await started.promise;
		cycle = ["new objective"];
		finish.resolve("investigate");
		await flush;

		expect(requests.map(request => request.text)).toEqual(["investigate"]);
	});

	test("drops the old LoopN prompt when its cycle is replaced during a preceding queued command", async () => {
		let cycle = ["old objective"];
		const { ctx, helpers, requests } = makeBuiltinCtx([
			{ text: "/new", mode: "followUp" },
			{ text: cycle[0]!, mode: "steer", loopNCycle: cycle },
		]);
		Object.defineProperty(ctx, "loopNCycle", { get: () => cycle });
		ctx.handleNewCommand = async () => {
			cycle = ["new objective"];
		};
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(requests).toEqual([]);
	});
});

describe("flushCompactionQueue loop parking", () => {
	test.each([
		["all-slash", [{ text: "/void-cmd", mode: "steer" }]],
		[
			"pre-command",
			[
				{ text: "/void-cmd", mode: "steer" },
				{ text: "plain follow-up", mode: "followUp" },
			],
		],
	] as Array<[string, CompactionQueuedMessage[]]>)(
		"%s drain parks the loop when the body is consumed locally",
		async (_name, queued) => {
			const { flush, prompt, pauseLoop, getLoopPrompt } = makeCtx(queued, "/void-cmd");
			await flush();
			await tick();
			expect(prompt).toHaveBeenCalledWith("/void-cmd", { images: undefined, richText: undefined });
			expect(pauseLoop).toHaveBeenCalledTimes(1);
			expect(getLoopPrompt()).toBeUndefined();
		},
	);

	test("drain keeps the loop armed when the body starts a turn", async () => {
		const { flush, pauseLoop, getLoopPrompt } = makeCtx([{ text: "plain body", mode: "steer" }], "plain body");
		await flush();
		await tick();
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(getLoopPrompt()).toBe("plain body");
	});

	test("returns an admitted first prompt to the editor when the session is lost", async () => {
		const queued: CompactionQueuedMessage[] = [
			{ text: "first draft", mode: "followUp", richText: ["first draft"] },
			{ text: "second draft", mode: "followUp" },
		];
		const { ctx, flush } = makeCtx(queued, undefined, "forward");
		let transitioning = false;
		let admitted = false;
		const finish = Promise.withResolvers<boolean>();
		Object.defineProperty(ctx.session, "isSessionTransitioning", {
			configurable: true,
			get: () => transitioning,
		});
		ctx.session.prompt = mock(async (_text: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			admitted = true;
			transitioning = true;
			return finish.promise;
		}) as unknown as typeof ctx.session.prompt;
		const returned: CompactionQueuedMessage[] = [];
		Object.assign(ctx, {
			restoreCompactionQueueToEditor: mock((_status?: string, detached?: readonly CompactionQueuedMessage[]) => {
				returned.push(...(detached ?? ctx.compactionQueuedMessages));
			}),
		});

		await flush();
		expect(admitted).toBe(true);
		expect(returned).toEqual(queued);
		finish.resolve(false);
		await tick();
	});

	test("does not return a first prompt already delivered in the lost session", async () => {
		const queued: CompactionQueuedMessage[] = [
			{ text: "delivered first", mode: "followUp" },
			{ text: "still queued", mode: "followUp" },
		];
		const { ctx, flush } = makeCtx(queued, undefined, "forward");
		let transitioning = false;
		const finish = Promise.withResolvers<boolean>();
		const delivered = { role: "user", content: "delivered first", timestamp: 1 } as AgentMessage;
		const withdraw = mock(() => false);
		Object.defineProperty(ctx.session, "isSessionTransitioning", {
			configurable: true,
			get: () => transitioning,
		});
		Object.assign(ctx.session, { withdrawUndeliveredQueuedMessages: withdraw });
		ctx.session.prompt = mock(
			async (
				_text: string,
				options?: { onPromptQueued?: (messages: readonly AgentMessage[]) => void; onPromptAdmitted?: () => void },
			) => {
				options?.onPromptQueued?.([delivered]);
				options?.onPromptAdmitted?.();
				transitioning = true;
				return finish.promise;
			},
		) as unknown as typeof ctx.session.prompt;
		const returned: CompactionQueuedMessage[] = [];
		Object.assign(ctx, {
			restoreCompactionQueueToEditor: mock((_status?: string, detached?: readonly CompactionQueuedMessage[]) => {
				returned.push(...(detached ?? ctx.compactionQueuedMessages));
			}),
		});

		await flush();
		expect(withdraw).toHaveBeenCalledWith([delivered]);
		expect(returned).toEqual([queued[1]]);
		finish.resolve(true);
		await tick();
	});

	test("does not return a directly admitted first prompt whose turn is streaming", async () => {
		const queued: CompactionQueuedMessage[] = [
			{ text: "running first", mode: "followUp" },
			{ text: "still queued", mode: "followUp" },
		];
		const { ctx, flush } = makeCtx(queued, undefined, "forward");
		let transitioning = false;
		const finish = Promise.withResolvers<boolean>();
		Object.defineProperty(ctx.session, "isSessionTransitioning", {
			configurable: true,
			get: () => transitioning,
		});
		Object.defineProperty(ctx.session, "agent", {
			configurable: true,
			value: { state: { isStreaming: true } },
		});
		ctx.session.prompt = mock(async (_text: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			transitioning = true;
			return finish.promise;
		}) as unknown as typeof ctx.session.prompt;
		const returned: CompactionQueuedMessage[] = [];
		Object.assign(ctx, {
			restoreCompactionQueueToEditor: mock((_status?: string, detached?: readonly CompactionQueuedMessage[]) => {
				returned.push(...(detached ?? ctx.compactionQueuedMessages));
			}),
		});

		await flush();
		expect(returned).toEqual([queued[1]]);
		finish.resolve(true);
		await tick();
	});

	test("failed drain restores the queue and leaves loop state alone", async () => {
		const queued: CompactionQueuedMessage[] = [{ text: "queued body", mode: "steer" }];
		const { ctx, flush, pauseLoop, getLoopPrompt } = makeCtx(queued, "queued body", "throw");
		await flush();
		await tick();
		// Loop parking happens when the main turn later observes the rejection, not in the drain.
		expect(ctx.compactionQueuedMessages).toEqual(queued);
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(getLoopPrompt()).toBe("queued body");
	});
});

describe("flushCompactionQueue after a queued compaction", () => {
	test.each([
		["hands held follow-ups back when /tree moved to another branch", [{ id: "e9" }], true],
		[
			"delivers them when the branch still continues from where they were queued",
			[{ id: "e1" }, { id: "e2" }],
			false,
		],
	])("%s", async (_name, branch, restored) => {
		const { ctx, prompt, flush } = makeCtx(
			[{ text: "held behind /compact", mode: "followUp" }],
			undefined,
			"forward",
		);
		const restoreCompactionQueueToEditor = mock(() => {});
		Object.assign(ctx, {
			yieldCompaction: undefined,
			// Set by the queued pass when it took over from the request.
			compactionQueueOrigin: { sessionId: "s1", leafId: "e1" },
			sessionManager: { getSessionId: () => "s1", getBranch: () => branch },
			restoreCompactionQueueToEditor,
		});
		await flush();
		expect(restoreCompactionQueueToEditor).toHaveBeenCalledTimes(restored ? 1 : 0);
		expect(prompt).toHaveBeenCalledTimes(restored ? 0 : 1);
		expect(ctx.compactionQueueOrigin).toBeUndefined();
	});
});
