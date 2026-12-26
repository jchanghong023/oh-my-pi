import { describe, expect, it } from "bun:test";
import { cfgTuiMouse } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

const image = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1sAAAAASUVORK5CYII=",
};

describe("Undo a history move in a text terminal", () => {
	const h = useModeHarness({ terminal: { columns: 120, rows: 40 } });

	async function openConversation(mouse: boolean, withImage = false) {
		const { mode, session, term } = h;
		cfgTuiMouse.set(mode.settings, mouse);
		const journal = session.sessionManager;
		journal.appendMessage({ role: "user", content: "First prompt", timestamp: 1 });
		const firstAnswer = journal.appendMessage({ ...createAssistantMessage("First answer"), timestamp: 2 });
		const leaf = journal.appendMessage({
			role: "user",
			content: withImage ? [{ type: "text", text: "Unanswered prompt" }, image] : "Unanswered prompt",
			richText: withImage ? ["Unanswered prompt ", { type: "image", n: 1 }] : undefined,
			timestamp: 3,
		});
		session.replaceMessagesFromSessionContext(journal.buildSessionContext().messages);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await term.waitFor(rows => rows.some(row => row.includes("Unanswered prompt")), 1500);
		return { journal, firstAnswer, leaf };
	}

	async function rewindImagePrompt() {
		const { mode, term } = h;
		void mode.showUserMessageSelector();
		await term.waitFor(() => mode.shell.overlays.open());
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Rewound 1 turn") && row.includes("Undo")));
		await term.waitFor(() => mode.composer.pendingImageLinks[0] !== undefined, 1500);
		expect(mode.composer.text()).toContain("Unanswered prompt");
		expect(mode.composer.pendingImages).toEqual([image]);
	}

	it.each(["Undo", "Alt+U"])("restores the original draft with %s after an image link resolves", async action => {
		const { journal, firstAnswer, leaf } = await openConversation(action === "Undo", true);
		const { mode, term } = h;
		mode.composer.setText("Original draft");
		mode.composer.attachImage(image, { link: "original.png" });
		const originalDraft = mode.composer.richText();

		await rewindImagePrompt();
		expect(journal.getLeafId()).toBe(firstAnswer);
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
		expect(journal.getLeafId()).toBe(leaf);
		expect(mode.composer.richText()).toEqual(originalDraft);
		expect(mode.composer.pendingImages).toEqual([image]);
		expect(mode.composer.pendingImageLinks).toEqual(["original.png"]);
	});

	it("keeps a replacement image even when the rewound draft text has not changed", async () => {
		const { journal, leaf } = await openConversation(false, true);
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
