import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { conversationPosition } from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as sketch from "../src/sketch/server";
import * as termdraw from "../src/termdraw/client";
import * as clipboard from "../src/utils/clipboard";
import * as opener from "../src/utils/open";
import { pressKey } from "./helpers/mode-terminal";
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

function sketchServer() {
	vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue();
	vi.spyOn(opener, "openPath").mockImplementation(() => {});
	return vi.spyOn(sketch, "startSketchServer").mockImplementation(() => {
		const result = Promise.withResolvers<Buffer | null>();
		return { url: "http://127.0.0.1:1/sketch/", result: result.promise, close: () => result.resolve(null) };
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

	it.each(["/sketch", "/termdraw"])(
		"returns a stale %s Ctrl+Enter draft without opening a canvas in the next session",
		async command => {
			const blocked = gate();
			const { mode, session, term } = await setup(pi => pi.on("input", blocked.hold));
			const worker = cancellingWorker();
			const server = sketchServer();
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			mode.composer.setRichText([`${command} `, { type: "image", n: 1 }], [IMAGE_ONE], ["original.png"]);
			pressKey(mode.shell, "ctrl+enter");
			try {
				await blocked.entered;
				expect(await session.newSession()).toBe(true);
				mode.composer.setText("new session draft");
			} finally {
				blocked.release();
				await mode.waitForSubmissionDispatches();
			}

			expect(worker).not.toHaveBeenCalled();
			expect(server).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();
			expect(mode.composer.text()).toStartWith(command);
			expect(mode.composer.text()).toEndWith("\n\nnew session draft");
			expect(mode.composer.pendingImages).toEqual([IMAGE_ONE]);
			expect(mode.composer.pendingImageLinks).toEqual(["original.png"]);
			await term.waitFor(rows => rows.some(row => row.includes("queued input returned to the editor")));
		},
	);

	it.each(["/requirements", "/solution"])(
		"returns a stale %s submission without entering the next session",
		async command => {
			const blocked = gate();
			const h = await setup(pi => pi.on("input", blocked.hold));
			const prompt = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
			const text = `${command} Investigate the original project's IR`;
			h.mode.composer.setText(text);
			const submitted = pressEnter(h);
			try {
				await blocked.entered;
				expect(await h.session.newSession()).toBe(true);
				h.mode.composer.setText("new session draft");
			} finally {
				blocked.release();
				await submitted;
			}

			expect(h.session.getVibeModeState()?.enabled).not.toBe(true);
			expect(prompt).not.toHaveBeenCalled();
			expect(h.mode.composer.text()).toBe(`${text}\n\nnew session draft`);
			await h.term.waitFor(rows => rows.some(row => row.includes("document mode command returned to the editor")));
		},
	);

	it.each([
		["enter", "pending"],
		["ctrl+enter", "pending"],
		["ctrl+enter", "active"],
	] as const)("opens /sketch with an attached image via %s while compaction is %s", async (key, compaction) => {
		const h = await setup();
		const { mode, session, term } = h;
		const server = sketchServer();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const link = "original.png";
		if (compaction === "pending") markCompactionPending(mode);
		else Object.defineProperty(session, "isCompacting", { configurable: true, value: true });
		mode.composer.setRichText(["/sketch ", { type: "image", n: 1 }], [IMAGE_ONE], [link]);

		if (key === "enter") {
			await pressEnter(h);
		} else {
			term.press(key);
			await term.waitFor(() => server.mock.calls.length > 0 || mode.compactionQueuedMessages.length > 0);
		}

		expect(server).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
		expect(mode.compactionQueuedMessages).toBeEmpty();
		expect(mode.composer.text()).not.toContain("/sketch");
		expect(mode.composer.pendingImages).toEqual([IMAGE_ONE]);
		expect(mode.composer.pendingImageLinks).toEqual([link]);
		expect(mode.composer.chips().map(chip => chip.data)).toMatchObject([{ type: "image", n: 1 }]);
	});

	it("retries a detached /sketch draft with its image after submission preparation fails", async () => {
		const h = await setup(pi => pi.on("input", async () => ({})));
		const { mode, session } = h;
		const server = sketchServer();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		vi.spyOn(session.extensionRunner!, "emitInput").mockRejectedValueOnce(new Error("Input preparation failed"));
		mode.composer.setRichText(["/sketch ", { type: "image", n: 1 }], [IMAGE_ONE]);

		await pressEnter(h);
		expect(server).not.toHaveBeenCalled();
		expect(mode.composer.text()).toContain("/sketch");
		expect(mode.composer.pendingImages).toEqual([IMAGE_ONE]);

		await pressEnter(h);
		expect(server).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
		expect(mode.composer.text()).not.toContain("/sketch");
		expect(mode.composer.pendingImages).toEqual([IMAGE_ONE]);
	});

	it("does not strip a typed media tag from /sketch's text arguments", async () => {
		const h = await setup();
		const server = sketchServer();
		const prompt = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		const literal = '/sketch <IMG id="1"/>';
		h.mode.composer.setRichText([`${literal} `, { type: "image", n: 1 }], [IMAGE_ONE]);

		h.term.press("ctrl+enter");
		await h.term.waitFor(() => prompt.mock.calls.length > 0 || server.mock.calls.length > 0);
		expect(server).not.toHaveBeenCalled();
		expect(prompt).toHaveBeenCalledWith(
			expect.stringContaining(literal),
			expect.objectContaining({ images: [IMAGE_ONE] }),
		);
	});

	it.each([false, true])("dequeues and replays => /sketch as a message (retry: %s)", async willRetry => {
		const h = await setup();
		const { mode, session } = h;
		const server = sketchServer();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const followUp = vi.spyOn(session, "followUp").mockResolvedValue();
		markCompactionPending(mode);
		mode.composer.setText("=> /sketch");
		await pressEnter(h);
		mode.handleDequeue();
		expect(mode.composer.text()).toBe("=> /sketch");
		await pressEnter(h);

		mode.yieldCompaction = undefined;
		await mode.flushCompactionQueue({ willRetry });
		if (willRetry) {
			expect(followUp).toHaveBeenCalledWith("/sketch", undefined, expect.anything());
			expect(prompt).not.toHaveBeenCalled();
		} else {
			expect(prompt).toHaveBeenCalledWith("/sketch", expect.objectContaining({ streamingBehavior: "followUp" }));
			expect(followUp).not.toHaveBeenCalled();
		}
		expect(server).not.toHaveBeenCalled();
	});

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

	it("returns several literal follow-ups in one replayable queue draft", async () => {
		const h = await setup();
		const { mode, session } = h;
		const worker = cancellingWorker();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const messages = ["first queued message", "/termdraw", "last queued message"];
		markCompactionPending(mode);
		for (const text of messages) {
			mode.composer.setText(`=> ${text}`);
			await pressEnter(h);
		}

		mode.yieldCompaction = undefined;
		mode.restoreCompactionQueueToEditor();
		expect(mode.composer.text()).toBe("=>\n1. first queued message\n2. /termdraw\n3. last queued message");
		await pressEnter(h);

		expect(prompt).toHaveBeenCalledWith(messages[0], expect.objectContaining({ followUps: messages.slice(1) }));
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
