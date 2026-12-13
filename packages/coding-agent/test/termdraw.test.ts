import { describe, expect, it, spyOn } from "bun:test";
import * as termdraw from "../src/termdraw/client";
import { runTermDraw } from "../src/termdraw/command";
import type { TermDrawOutput } from "../src/termdraw/protocol";
import { interactiveFixture } from "./helpers/ucodingagen25";
import { IMAGE_ONE as image, IMAGE_TWO as newerImage } from "./helpers/tcodingagen23";

describe("/termdraw in the terminal", () => {
	const fixture = interactiveFixture("omp-termdraw-", { columns: 120, rows: 36 });

	async function open() {
		fixture.mode.composer.setText("/termdraw");
		fixture.term.press("enter");
		await fixture.term.waitFor(rows => rows.some(row => row.includes("termDRAW!") && row.includes("Tools")));
	}

	function drag(x1: number, x2: number, y: number) {
		const { term } = fixture;
		term.mouse({ x: x1, y, button: "left", action: "press" });
		term.mouse({ x: x2, y, button: "left", action: "move" });
		term.mouse({ x: x2, y, button: "left", action: "release" });
	}

	it("retains a mouse stroke across resize and Ctrl+S inserts both strokes without sending", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		const submitted = mode.getUserInput();
		await term.settle();
		await open();
		term.press("b");
		await term.waitFor(rows => rows.some(row => row.includes("brush:")));
		term.mouse({ x: 10, y: 8, button: "left", action: "press" });
		term.mouse({ x: 14, y: 8, button: "left", action: "move" });
		await term.waitFor(rows => rows[8]?.slice(10, 15) === "#####");
		term.resize(98, 32);
		// Releasing the old drag over the footer and clicking again while the new frame is pending
		// must not finish the old stroke at a new coordinate or replay the stale click after resize.
		term.mouse({ x: 20, y: 31, button: "left", action: "release" });
		drag(20, 24, 12);
		await term.waitFor(rows => rows[0]?.at(97) === "╮" && rows[8]?.slice(10, 15) === "#####");
		drag(12, 16, 10);
		await term.waitFor(rows => rows[10]?.slice(12, 17) === "#####");
		term.press("ctrl+s");
		const drawing = "```text\n         #####\n\n           #####\n```";
		await term.waitFor(() => mode.composer.text() === `${drawing}\n` && mode.shell.focused() === mode.composer.field);
		term.press("enter");
		expect((await submitted).text).toBe(drawing);
	});

	it("keeps decoded keys and paste in the canvas while background dialogs request focus", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const ui = mode.getToolUIContext()!;
		const seen: string[] = [];
		let drawing = false;
		const early = ui.onTerminalInput(data => {
			if (!drawing) return;
			seen.push(data);
			return { consume: true };
		});
		const askAbort = new AbortController();
		const approvalAbort = new AbortController();
		await open();
		const canvas = mode.shell.focused();
		drawing = true;
		const late = ui.onTerminalInput(data => {
			seen.push(data);
			return { consume: true };
		});
		try {
			const ask = ui.askDialog!([{ id: "go", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }], {
				signal: askAbort.signal,
			});
			await term.waitFor(() => mode.focusAsk());
			expect(mode.shell.focused()).toBe(canvas);
			askAbort.abort();
			await ask;

			const prompt = "Allow fixture tool\nDetails of fixture approval";
			const approval = ui.approve!({ compact: prompt, full: prompt }, { signal: approvalAbort.signal });
			await term.waitFor(() => mode.approvalOwnsComposer);
			expect(mode.shell.focused()).toBe(canvas);
			await runTermDraw(
				{ name: "termdraw", args: "", text: "/termdraw" },
				{ ctx: mode, input: { richText: ["/termdraw ", { type: "image", n: 1 }], images: [image] } },
			);
			// A refused canvas returns the consumed attachment as its visible chip; the
			// `/termdraw` word the submission consumed never comes back as prompt text.
			expect(mode.composer.text()).toBe("📷 #1");
			expect(mode.composer.pendingImages).toEqual([image]);
			term.paste("b\nmust not become keyboard shortcuts or composer text");
			term.feed("\x1b[113;5:3ut"); // A Ctrl+Q release does not cancel; plain T selects text.
			await term.waitFor(rows => rows.some(row => row.includes("Text mode")));
			drag(10, 10, 8);
			// OMP decodes a Kitty keypad key, a modifyOtherKeys record, and Kitty associated text.
			term.feed("\x1b[57400u\x1b[27;2;33~\x1b[120;1;65u");
			await term.waitFor(rows => rows[8]?.slice(10, 13) === "1!A");
			// OMP splits bare Escape from the following mouse report and B in the same read.
			term.feed("\x1b\x1b[<35;1;1Mb");
			await term.waitFor(rows => rows.some(row => row.includes("brush:")));
			term.feed("\x1b[1099::115;5u"); // Non-Latin key with Ctrl and Latin base S.
			await term.waitFor(() => mode.composer.text().includes("1!A") && mode.shell.focused() !== canvas);
			expect(seen).toEqual([]);
			expect(mode.composer.text()).not.toContain("must not become");
			await term.waitFor(rows => rows.some(row => row.includes("Allow fixture tool")));
			approvalAbort.abort();
			await approval;

			term.press("j");
			await term.waitFor(() => seen.length === 1); // New interceptors resume outside the canvas.
		} finally {
			askAbort.abort();
			approvalAbort.abort();
			late();
			early();
		}
	});

	it("routes enhanced clipboard text only to the canvas and discards an unsupported bitmap without a chat notice", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		const pasted: string[] = [];
		const start = termdraw.startTermDrawWorker;
		const observe = spyOn(termdraw, "startTermDrawWorker").mockImplementation((...args) => {
			const worker = start(...args);
			return {
				close: worker.close,
				send(message) {
					if (message.type === "paste") pasted.push(message.paste.text);
					worker.send(message);
				},
			};
		});
		await open();
		const seen: string[] = [];
		const stop = mode.interceptInput(event => {
			if (event.type === "osc") seen.push(event.raw);
			return false;
		});
		const osc = (metadata: string, payload?: string) =>
			term.feed(`\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`);
		const data = (mime: string, text?: string) =>
			osc(`type=read:status=DATA:mime=${btoa(mime)}`, text === undefined ? undefined : btoa(text));
		const list = (...mimes: string[]) => {
			osc("type=read:status=OK");
			for (const mime of mimes) data(mime);
			osc("type=read:status=DONE");
		};
		try {
			list("image/png");
			term.feed("\x1b]9911;fixture\x1b\\");
			await term.waitFor(() => seen.some(raw => raw.includes("fixture")), 1_200);
			expect(seen.filter(raw => raw.includes("5522"))).toEqual([]);

			list("image/png", "text/plain");
			osc("type=read:status=OK");
			data("text/plain", "CANVAS");
			osc("type=read:status=DONE");
			await term.waitFor(() => pasted.length > 0, 1_200);
			expect(pasted).toEqual(["CANVAS"]);

			list("text/plain");
			term.press("ctrl+q");
			await term.waitFor(() => mode.shell.focused() === mode.composer.field, 1_200);
			data("text/plain", "late canvas paste");
			osc("type=read:status=DONE");
			await term.settle();
			expect(mode.composer.text()).toBe("");
			expect(term.text()).not.toMatch(/Clipboard paste has no supported|Image paste is not supported/);
		} finally {
			stop();
			observe.mockRestore();
		}
	});

	it("cancels a drawing without altering a draft, then inserts an empty drawing at the inline command's location", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const draft = ["Keep this\n", { type: "image", n: 1 }, "\n\nAfter the drawing"] as const;
		mode.composer.setRichText(draft, [image]);
		const before = mode.composer.richText();
		const offset = mode.composer.text().lastIndexOf("\n");
		const openInline = async () => {
			mode.composer.setCursor(offset);
			term.type("/termd");
			await term.waitFor(
				rows => mode.composer.completing() && rows.some(row => row.includes("Draw an ASCII diagram")),
			);
			term.press("enter");
			await term.waitFor(rows => rows.some(row => row.includes("termDRAW!") && row.includes("Tools")));
		};
		for (const key of ["ctrl+q", "ctrl+c"]) {
			await openInline();
			term.press("b");
			await term.waitFor(rows => rows.some(row => row.includes("brush:")));
			drag(6, 10, 7);
			await term.waitFor(rows => rows[7]?.slice(6, 11) === "#####");
			term.press(key);
			await term.waitFor(() => mode.shell.focused() === mode.composer.field);
			expect(mode.composer.richText()).toEqual(before);
			expect(mode.composer.pendingImages).toEqual([image]);
		}
		await openInline();
		term.press("enter");
		await term.waitFor(() => mode.composer.text().includes("```text\n \n```"));
		expect(mode.composer.richText()).toEqual(["Keep this\n", before[1], "\n```text\n \n```\n\nAfter the drawing"]);
		expect(mode.composer.pendingImages).toEqual([image]);
	});

	it("recovers from a drawing worker failure and does not deliver an obsolete result", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		let publish: ((message: TermDrawOutput) => void) | undefined;
		const worker = spyOn(termdraw, "startTermDrawWorker").mockImplementation((onMessage, onFailure) => {
			publish = onMessage;
			queueMicrotask(() => onFailure(new Error("drawing library could not load")));
			return { close() {}, send() {} };
		});
		try {
			mode.composer.setRichText(["/termdraw ", { type: "image", n: 1 }], [image]);
			term.press("enter");
			await term.waitFor(rows => rows.some(row => row.includes("drawing library could not load")));
			expect(mode.composer.pendingImages).toEqual([image]);
			expect(mode.composer.text()).not.toContain("/termdraw");
			term.type("still editing");
			await term.waitFor(() => mode.composer.text().includes("still editing"));
			publish?.({ type: "save", art: "OBSOLETE DRAWING" });
			expect(mode.composer.text()).not.toContain("OBSOLETE DRAWING");

			mode.composer.setRichText(["draft ", { type: "image", n: 1 }], [newerImage]);
			mode.composer.setCursor(1);
			term.type("X");
			await term.waitFor(() => mode.composer.text().startsWith("dXraft "));
			const before = mode.composer.richText();
			const cursor = mode.composer.cursor();
			const length = mode.composer.text().length;
			await runTermDraw(
				{ name: "termdraw", args: "", text: "/termdraw" },
				{ ctx: mode, input: { images: [image] } },
			);
			expect(mode.composer.pendingImages).toEqual([newerImage, image]);
			expect(mode.composer.richText()).toEqual([
				expect.objectContaining({ type: "image", n: 2 }),
				`\n\n${before[0]}`,
				...before.slice(1),
			]);
			expect(mode.composer.cursor()).toBe(cursor + mode.composer.text().length - length);
			mode.composer.undo();
			expect(mode.composer.richText()).toEqual(before);
			expect(mode.composer.cursor()).toBe(cursor);
			mode.composer.undo();
			expect(mode.composer.text()).toStartWith("draft ");
		} finally {
			worker.mockRestore();
		}
	});
});
