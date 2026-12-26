import { describe, expect, it, vi } from "bun:test";
import { useModeHarness } from "./helpers/tcodingagen19";
import { IMAGE_ONE } from "./helpers/tcodingagen23";

const DRAFT = "review this /advisor con";

describe("WeLink local input", () => {
	const h = useModeHarness();

	it("returns a refused Enter submission to the composer with its text, image, and audio", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.yellowChat = { on: true, command() {} };
		const audio = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" } as const;
		h.mode.composer.setRichText(["keep this ", { type: "image", n: 1 }, " "], [IMAGE_ONE]);
		h.mode.composer.attachAudio(audio, { duration: 3 });
		const original = h.mode.composer.richText();
		h.term.press("enter");
		await h.term.waitFor(rows => rows.some(row => row.includes("/welink off")));
		expect(h.mode.composer.richText()).toEqual(original);
		expect(h.mode.composer.pendingImages).toEqual([IMAGE_ONE]);
		expect(h.mode.composer.pendingAudios).toEqual([audio]);
	});

	it("keeps a draft when confirming an action offered before takeover and stops offering that action", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const configure = vi.spyOn(h.mode, "showAdvisorConfigure").mockImplementation(() => {});
		const row = (rows: string[]) => rows.some(line => line.includes("Open the advisor configuration editor"));
		h.term.type(DRAFT);
		await h.term.waitFor(row);
		h.mode.yellowChat = { on: true, command() {} };
		h.term.press("tab");
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(DRAFT);
		expect(configure).not.toHaveBeenCalled();

		// Force another lookup under takeover, then check the same action still works in receive-only mode.
		h.mode.composer.setText("");
		h.term.type(DRAFT);
		await h.term.settle();
		expect(row(h.term.screen())).toBe(false);
		h.mode.yellowChat = { on: false, command() {} };
		h.mode.composer.setText("");
		h.term.type(DRAFT);
		await h.term.waitFor(row);
		h.term.press("tab");
		await h.term.settle();
		expect(configure).toHaveBeenCalledTimes(1);
		expect(h.mode.composer.text()).toBe("review this ");
	});
});
