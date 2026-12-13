/**
 * Fork regression: the migrated defaults moved the thinking cycle to Alt+E and
 * Plan to Shift+Tab. An explicit binding that lands on one of those default
 * chords must still win, including the thinking cycle's yielded Alt+E.
 */
import { describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, type InputContextOptions } from "../helpers/tcodingagen16";
import { key } from "../ui/composer/harness";

function wired(options: InputContextOptions = {}) {
	const t = createInputContext(options);
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	return { ...t, controller };
}

describe("explicit keybindings outrank default chords", () => {
	it("lets a user bind Plan onto the default thinking chord", () => {
		const manager = KeybindingsManager.inMemory({ "app.plan.toggle": "alt+e" });
		const altE = key("\x1be");
		expect(manager.matches(altE, "app.plan.toggle")).toBe(true);
		expect(manager.matches(altE, "app.thinking.cycle")).toBe(false);
		expect(manager.keysFor("app.thinking.cycle")).not.toContain("alt+e");

		const t = wired({ keys: { "app.plan.toggle": "alt+e" } });
		const cycle = vi.fn();
		Object.assign(t.session, { cycleThinkingLevel: cycle });
		expect(t.press("alt+e")).toBe("composer");
		expect(t.fn.handlePlanModeCommand).toHaveBeenCalledTimes(1);
		expect(cycle).not.toHaveBeenCalled();
	});

	it("lets a user bind the thinking cycle onto Plan's default chord", () => {
		const t = wired({ keys: { "app.thinking.cycle": "shift+tab" } });
		const cycle = vi.fn();
		Object.assign(t.session, { cycleThinkingLevel: cycle });
		expect(t.press("shift+tab")).toBe("composer");
		expect(cycle).toHaveBeenCalledTimes(1);
		expect(t.fn.handlePlanModeCommand).not.toHaveBeenCalled();
	});
});
