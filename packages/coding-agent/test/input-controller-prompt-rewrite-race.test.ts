/**
 * Fork regression: a prompt rewrite resolves after the draft it was started on
 * left the composer, and the user typed the same text again. The late reply
 * must be dropped, not applied to the new draft; sending the draft (Enter or
 * the follow-up key) must also stop the rewrite.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as promptEnhancement from "@oh-my-pi/pi-coding-agent/modes/controllers/prompt-enhancement";
import { createInputContext, type InputContextOptions } from "./helpers/tcodingagen16";

function wired(options: InputContextOptions = {}) {
	const t = createInputContext(options);
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	return { ...t, controller };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("prompt rewrite draft identity", () => {
	it("drops a late rewrite after a cleared draft was retyped with the same text", async () => {
		const t = wired();
		const reply = Promise.withResolvers<string>();
		vi.spyOn(promptEnhancement, "enhancePrompt").mockReturnValue(reply.promise);
		t.editor.setText("original draft");
		t.press("alt+u");
		expect(t.fn.showStatus).toHaveBeenCalledWith(expect.stringContaining("Optimizing prompt"), expect.anything());

		t.editor.clearDraft();
		t.editor.setText("original draft");
		reply.resolve("late rewrite");
		await reply.promise;

		expect(t.editor.expandedText()).toBe("original draft");
		expect(t.fn.replaceStatus).toHaveBeenCalledWith("prompt-enhancement", "Prompt optimization canceled");
		expect(t.fn.showStatus).not.toHaveBeenCalledWith("Prompt optimized", expect.anything());
	});

	it("cancels an in-flight rewrite when the draft is sent as a follow-up", async () => {
		const t = wired({
			ctx: { loopModeEnabled: false, goalModeEnabled: false, handleGoalModeCommand: vi.fn(async () => true) },
		});
		const reply = Promise.withResolvers<string>();
		const enhance = vi.spyOn(promptEnhancement, "enhancePrompt").mockReturnValue(reply.promise);
		t.editor.setText("original draft");
		t.press("alt+u");
		const signal = enhance.mock.calls[0]?.[2];
		expect(signal?.aborted).toBe(false);

		await t.controller.handleFollowUp();
		expect(signal?.aborted).toBe(true);
		expect(t.session.prompt).toHaveBeenCalledTimes(1);

		t.editor.setText("original draft");
		reply.resolve("late rewrite");
		await reply.promise;
		expect(t.editor.expandedText()).toBe("original draft");
	});
});
