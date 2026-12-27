import { describe, expect, it } from "bun:test";
import { cfgTuiMouse } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

const image = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1sAAAAASUVORK5CYII=",
};
const audio = { type: "audio" as const, mimeType: "audio/mpeg", data: "YXVkaW8=" };

describe("Undo a history move in a text terminal", () => {
	const h = useModeHarness({ terminal: { columns: 120, rows: 40 } });

	async function openConversation(mouse: boolean, attachment?: "image" | "audio") {
		const { mode, session, term } = h;
		cfgTuiMouse.set(mode.settings, mouse);
		const journal = session.sessionManager;
		journal.appendMessage({ role: "user", content: "First prompt", timestamp: 1 });
		const firstAnswer = journal.appendMessage({ ...createAssistantMessage("First answer"), timestamp: 2 });
		const media = attachment === "image" ? image : attachment === "audio" ? audio : undefined;
		const leaf = journal.appendMessage({
			role: "user",
			content: media ? [{ type: "text", text: "Unanswered prompt" }, media] : "Unanswered prompt",
			richText: attachment ? ["Unanswered prompt ", { type: attachment, n: 1 }] : undefined,
			timestamp: 3,
		});
		session.replaceMessagesFromSessionContext(journal.buildSessionContext().messages);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await term.waitFor(rows => rows.some(row => row.includes("Unanswered prompt")), 1500);
		return { journal, firstAnswer, leaf };
	}

	async function rewindPrompt() {
		const { mode, term } = h;
		void mode.showUserMessageSelector();
		await term.waitFor(() => mode.shell.overlays.open());
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Rewound 1 turn") && row.includes("Undo")));
		expect(mode.composer.text()).toContain("Unanswered prompt");
	}

	async function rewindImagePrompt() {
		await rewindPrompt();
		await h.term.waitFor(() => h.mode.composer.pendingImageLinks[0] !== undefined, 1500);
		expect(h.mode.composer.pendingImages).toEqual([image]);
	}

	async function undoRewind(action: "Undo" | "Alt+U" = "Alt+U") {
		const { term } = h;
		if (action === "Undo") {
			const rows = term.screen();
			const row = rows.findIndex(line => line.includes("Undo"));
			const col = rows[row]!.indexOf("Undo");
			term.mouse({ x: col, y: row, button: "left", action: "press" });
			term.mouse({ x: col, y: row, button: "left", action: "release" });
		} else {
			term.press("alt+u");
		}
		await term.waitFor(rows => rows.some(row => row.includes("Rewind undone")), 1500);
	}

	it.each([
		["image", "Undo"],
		["image", "Alt+U"],
		["audio", "Undo"],
		["audio", "Alt+U"],
	] as const)("restores the %s draft and its source with %s", async (kind, action) => {
		const isImage = kind === "image";
		const { journal, firstAnswer, leaf } = await openConversation(action === "Undo", isImage ? "image" : undefined);
		const { composer } = h.mode;
		const link = isImage ? "original.png" : "original.mp3";
		composer.setText("Original draft");
		if (isImage) composer.attachImage(image, { link });
		else composer.attachAudio(audio, { link });
		const originalDraft = composer.richText();

		if (isImage) await rewindImagePrompt();
		else await rewindPrompt();
		expect(journal.getLeafId()).toBe(firstAnswer);
		await undoRewind(action);
		expect(journal.getLeafId()).toBe(leaf);
		expect(composer.richText()).toEqual(originalDraft);
		if (isImage) expect(composer.pendingImages).toEqual([image]);
		else expect(composer.pendingAudios).toEqual([audio]);
		expect(isImage ? composer.pendingImageLinks : composer.pendingAudioLinks).toEqual([link]);
	});

	it("keeps a replacement audio attachment even when the rewound draft text has not changed", async () => {
		const { journal, leaf } = await openConversation(false, "audio");
		const { composer } = h.mode;
		composer.setText("Original draft");

		await rewindPrompt();
		const richText = composer.richText();
		const replacement = { ...audio, data: "bmV3IGF1ZGlv" };
		composer.setRichText([], []);
		composer.insertRichText(richText, undefined, undefined, [replacement]);
		expect(composer.richText()).toEqual(richText);

		await undoRewind();
		expect(journal.getLeafId()).toBe(leaf);
		expect(composer.pendingAudios).toEqual([replacement]);
		expect(composer.richText()).toEqual(richText);
	});

	it("keeps a replacement image even when the rewound draft text has not changed", async () => {
		const { journal, leaf } = await openConversation(false, "image");
		const { mode, term } = h;
		mode.composer.setText("Original draft");
		await rewindImagePrompt();
		const richText = mode.composer.richText();
		const replacement = {
			...image,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
		};
		mode.composer.setRichText(richText, [replacement]);

		term.press("alt+u");
		await term.waitFor(rows => rows.some(row => row.includes("Rewind undone")), 1500);
		expect(journal.getLeafId()).toBe(leaf);
		expect(mode.composer.richText()).toEqual(richText);
		expect(mode.composer.pendingImages).toEqual([replacement]);
	});

	it("lets an explicit Alt+U open the tree instead of undoing the rewind", async () => {
		const { journal, firstAnswer } = await openConversation(false);
		const { mode, term } = h;
		mode.keybindings.setUserBindings({ "app.session.tree": "alt+u" });
		await rewindPrompt();
		expect(term.screen().find(row => row.includes("Undo"))).not.toMatch(/Alt\+U|⌥U/i);

		term.press("alt+u");
		await term.waitFor(rows => rows.some(row => row.includes("Session Tree")));
		expect(journal.getLeafId()).toBe(firstAnswer);
	});

	it("lets the keyboard undo /tree without losing later typing or attachments", async () => {
		const { journal, firstAnswer, leaf } = await openConversation(false);
		const { mode, term } = h;
		term.type("/tree");
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Session Tree")));
		term.type("Unanswered prompt");
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Navigated to selected point") && row.includes("Undo")));
		expect(journal.getLeafId()).toBe(firstAnswer);
		expect(mode.composer.text()).toBe("Unanswered prompt");
		mode.composer.setText("Updated draft");
		mode.composer.attachImage(image, { link: "attachment.png" });
		term.press("alt+u");
		await term.waitFor(rows => rows.some(row => row.includes("Rewind undone")));
		expect(journal.getLeafId()).toBe(leaf);
		expect(mode.composer.text()).toContain("Updated draft");
		expect(mode.composer.pendingImages).toEqual([image]);
		expect(mode.composer.pendingImageLinks).toEqual(["attachment.png"]);
	});
});
