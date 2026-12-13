import { describe, expect, it, type Mock, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { contextDisplay, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

describe("InputController tool output expansion", () => {
	it.each([
		["flips the reactive expansion flag", "detailed" as const, false, true, "Tool output expansion: enabled"],
		[
			"does not expand hidden tool activity and explains why",
			"clean" as const,
			true,
			false,
			expect.stringContaining("/settings"),
		],
	])("%s", (_name, displayMode, hidden, expanded, status) => {
		const showStatus = vi.fn();
		const ctx = {
			displayMode,
			hideToolActivity: hidden,
			toolOutputExpanded: false,
			keybindings: KeybindingsManager.inMemory(),
			showStatus,
		} as unknown as InteractiveModeContext;
		new InputController(ctx).toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(expanded);
		if (!expanded) expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("/settings"));
	});

	it("routes Ctrl+O to compact details instead of expanding transcript blocks", () => {
		const showStatus = vi.fn();
		const toggleCompactDetails = vi.fn(() => true);
		const ctx = {
			displayMode: "compact",
			hideToolActivity: true,
			toolOutputExpanded: false,
			toggleCompactDetails,
			showStatus,
		} as unknown as InteractiveModeContext;

		new InputController(ctx).toggleToolOutputExpansion();

		expect(toggleCompactDetails).toHaveBeenCalledTimes(1);
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("reports a turn with no diff instead of claiming compact tool activity is hidden", () => {
		const showStatus = vi.fn();
		const toggleCompactDetails = vi.fn(() => false);
		const ctx = {
			displayMode: "compact",
			hideToolActivity: true,
			toolOutputExpanded: false,
			toggleCompactDetails,
			showStatus,
		} as unknown as InteractiveModeContext;

		new InputController(ctx).toggleToolOutputExpansion();

		expect(toggleCompactDetails).toHaveBeenCalledTimes(1);
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("No diff to expand"));
		expect(showStatus).not.toHaveBeenCalledWith(expect.stringContaining("Tool activity is hidden"));
	});
});

describe("InputController display mode cycle", () => {
	it("cycles detailed, concise, clean and compact, persisting each and rebuilding scrollback", () => {
		const settings = Settings.isolated();
		const replayHistory = vi.fn();
		const ctx = createInteractiveModeContext({ settings, shell: { host: { replayHistory } } });
		const showStatus = ctx.showStatus as unknown as Mock<(message: string) => void>;
		const display = contextDisplay(ctx);
		const controller = new InputController(ctx);

		expect(ctx.displayMode).toBe("detailed");
		expect(ctx.cleanTranscript).toBe(false);

		for (const [index, mode] of (["concise", "clean", "compact", "detailed"] as const).entries()) {
			ctx.toolOutputExpanded = true;
			controller.cycleToolActivity();
			expect(ctx.displayMode).toBe(mode);
			expect(ctx.cleanTranscript).toBe(mode === "clean" || mode === "compact");
			expect(ctx.hideToolActivity).toBe(mode === "clean" || mode === "compact");
			expect(ctx.toolActivity).toBe(mode === "clean" || mode === "compact" ? "hidden" : mode);
			expect(cfgDisplayToolActivity.get(settings)).toBe(mode);
			expect(ctx.toolOutputExpanded).toBe(false);
			expect(display.compactDetails()).toBe(false);
			expect(replayHistory).toHaveBeenCalledTimes(index + 1);
			expect(showStatus).toHaveBeenLastCalledWith(
				mode === "clean" || mode === "compact"
					? expect.stringContaining(`Display mode: ${mode}`)
					: `Tool activity: ${mode}`,
			);
		}
	});
});
