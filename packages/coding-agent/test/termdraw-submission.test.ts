import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { conversationPosition } from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as termdraw from "../src/termdraw/client";
import { gate } from "./helpers/tcodingagen16";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";
import { IMAGE_ONE, IMAGE_TWO } from "./helpers/tcodingagen23";

let harness: ModeHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

async function setup(factory?: ExtensionFactory) {
	const runtime = new ExtensionRuntime();
	harness = await createModeHarness({
		setup: () => {
			cfgStartupQuiet.set(Settings.instance, true);
		},
		session: ({ dir, sessionManager, modelRegistry }) => ({
			extensionRunner: new ExtensionRunner([], runtime, dir, sessionManager, modelRegistry),
		}),
	});
	const { mode, session, term, dir } = harness;
	if (factory) {
		const extension = await loadExtensionFromFactory(factory, dir, new EventBus(), runtime, "termdraw-submit");
		await session.extensionRunner!.addExtensions([extension]);
	}
	await mode.init({ suppressWelcomeIntro: true });
	mode.shell.focus(mode.composer.field);
	return { mode, session, term };
}

function pressEnter({ mode, term }: Pick<ModeHarness, "mode" | "term">): Promise<void> {
	const composer = mode.composer;
	const onSubmit = composer.onSubmit!;
	const finished = Promise.withResolvers<void>();
	composer.onSubmit = (...args) => {
		composer.onSubmit = onSubmit;
		finished.resolve(Promise.resolve(onSubmit(...args)));
	};
	term.press("enter");
	return finished.promise;
}

function markCompactionPending(mode: ModeHarness["mode"]): void {
	mode.yieldCompaction = { text: "/compact", ...conversationPosition(mode.sessionManager) };
}

function cancellingWorker() {
	return vi.spyOn(termdraw, "startTermDrawWorker").mockImplementation(publish => {
		queueMicrotask(() => publish({ type: "cancel" }));
		return { close() {}, send() {} };
	});
}

describe("drawing submissions", () => {
	it.each(["deferred extension", "input hook"] as const)(
		"does not open a canvas or restore the old images after Enter waits for a %s across a session switch",
		async waitKind => {
			const blocked = gate();
			const h = await setup(waitKind === "input hook" ? pi => pi.on("input", blocked.hold) : undefined);
			const { mode, session } = h;
			if (waitKind === "deferred extension") session.setDeferredExtensionLoader(blocked.hold);
			const worker = cancellingWorker();
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			const oldSession = mode.sessionManager.getSessionId();
			mode.composer.setRichText(["/termdraw ", { type: "image", n: 1 }], [IMAGE_ONE]);
			const submitted = pressEnter(h);
			try {
				await blocked.entered;
				expect(await session.newSession()).toBe(true);
				expect(mode.sessionManager.getSessionId()).not.toBe(oldSession);
				mode.composer.setRichText(["new session draft ", { type: "image", n: 1 }], [IMAGE_TWO]);
				mode.shell.focus(mode.composer.field);
			} finally {
				blocked.release();
				await submitted;
			}
			expect(mode.composer.text()).toContain("new session draft");
			expect(mode.composer.pendingImages).toEqual([IMAGE_TWO]);
			expect(worker).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();
		},
	);

	it.each([false, true])("dequeues and replays => /termdraw as a message (retry: %s)", async willRetry => {
		const h = await setup();
		const { mode, session } = h;
		const worker = cancellingWorker();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const followUp = vi.spyOn(session, "followUp").mockResolvedValue();
		markCompactionPending(mode);
		mode.composer.setText("=> /termdraw");
		await pressEnter(h);
		mode.handleDequeue();
		expect(mode.composer.text()).toBe("=> /termdraw");
		await pressEnter(h);

		mode.yieldCompaction = undefined;
		await mode.flushCompactionQueue({ willRetry });
		if (willRetry) {
			expect(followUp).toHaveBeenCalledWith("/termdraw", undefined, expect.anything());
			expect(prompt).not.toHaveBeenCalled();
		} else {
			expect(prompt).toHaveBeenCalledWith("/termdraw", expect.objectContaining({ streamingBehavior: "followUp" }));
			expect(followUp).not.toHaveBeenCalled();
		}
		expect(worker).not.toHaveBeenCalled();
	});

	it.each([false, true])("replays => /termdraw through a registered plugin (retry: %s)", async willRetry => {
		const draw = vi.fn(async (_args: string) => {});
		const h = await setup(pi => {
			pi.registerCommand("termdraw", { description: "Draw from the extension", handler: draw });
		});
		const worker = cancellingWorker();
		markCompactionPending(h.mode);
		h.mode.composer.setText("=> /termdraw");
		await pressEnter(h);
		expect(draw).not.toHaveBeenCalled();

		h.mode.yieldCompaction = undefined;
		await h.mode.flushCompactionQueue({ willRetry });
		expect(draw).toHaveBeenCalledTimes(1);
		expect(draw).toHaveBeenCalledWith("", expect.anything());
		expect(worker).not.toHaveBeenCalled();
	});

	it.each(["enter", "ctrl+enter"] as const)(
		"runs pending compaction while a canvas opened by %s stays open",
		async key => {
			const { mode, session, term } = await setup();
			const close = vi.fn();
			vi.spyOn(termdraw, "startTermDrawWorker").mockImplementation(publish => ({
				close,
				send(message) {
					if (message.type === "resize") {
						publish({ type: "frame", viewport: message.viewport, lines: ["Drawing regression canvas"] });
					}
				},
			}));
			for (const content of ["first message", "second message"]) {
				mode.sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() });
			}
			const compact = vi.spyOn(session, "compact").mockResolvedValue({
				summary: "Prior messages",
				firstKeptEntryId: mode.sessionManager.getLeafId()!,
				tokensBefore: 100,
			});
			markCompactionPending(mode);
			mode.composer.setText("/termdraw");
			term.press(key);
			await term.waitFor(rows => rows.some(row => row.includes("Drawing regression canvas")));

			mode.composer.setText("a fresh draft");
			mode.runYieldCompaction();
			await term.waitFor(() => compact.mock.calls.length === 1);
			expect(close).not.toHaveBeenCalled();
			term.press("ctrl+q");
			await term.waitFor(() => mode.shell.focused() === mode.composer.field);
			expect(mode.composer.text()).toBe("a fresh draft");
		},
	);
});
