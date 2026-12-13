import { describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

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
