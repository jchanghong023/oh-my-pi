/**
 * Fork regression: the migrated defaults moved the thinking cycle to Alt+E and
 * Plan to Shift+Tab. An explicit binding that lands on one of those default
 * chords must still win, including the thinking cycle's yielded Alt+E.
 */
import { describe, expect, it, vi } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { MATCH_TIER, UnifiedMentionEngine } from "../../src/autocomplete/mentions";
import { PromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { buildHotkeysMarkdown, hotkeyGroups } from "../../src/ui/keys/hotkeys";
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

	it("shows the resolved bindings when an existing F4 retry displaces the compact tool records shortcut", () => {
		const manager = KeybindingsManager.inMemory({ "app.retry": "f4" });
		expect(manager.matchesId("f4", "app.tools.activity")).toBe(false);
		expect(manager.matchesId("f4", "app.retry")).toBe(true);
		const help = buildHotkeysMarkdown(manager, "compact");
		expect(help).toMatch(/Disabled.*tool records/);
		expect(help).toMatch(/F4.*Retry last failed turn/);
		expect(help).toMatch(/file diffs/);
	});

	it("offers compact display in a detailed text terminal but not in the native hotkey sheet", () => {
		const manager = KeybindingsManager.inMemory();
		for (const [mode, advertisedModes] of [
			["native", /detailed, concise, clean\)/],
			["detailed", /detailed, concise, clean, compact\)/],
		] as const) {
			const rows = hotkeyGroups(manager, mode).flatMap(group => group.rows);
			expect(rows.find(row => row.action.startsWith("Cycle display mode"))?.action).toMatch(advertisedModes);
		}
	});

	it("opens the session tree instead of switching the scope of an empty @", () => {
		const t = wired({ keys: { "app.session.tree": "shift+tab" } });
		const previous = getKeybindings();
		setKeybindings(t.ctx.keybindings);
		try {
			const basePath = process.cwd();
			const unifiedMentions = new UnifiedMentionEngine({
				getBasePath: () => basePath,
				sources: [
					{
						id: "chat",
						label: "Chat",
						querySync: () => ({
							category: "chat",
							items: [],
							bestTier: MATCH_TIER.None,
							total: 0,
							available: true,
						}),
					},
				],
			});
			t.editor.setText("@");
			t.editor.setAutocomplete(
				new PromptActionAutocompleteProvider([], basePath, [], undefined, undefined, undefined, undefined, {
					unifiedMentions,
				}),
			);
			expect(t.editor.completing()).toBe(true);
			t.press("shift+tab");
			expect(t.fn.showTreeSelector).toHaveBeenCalledTimes(1);
			expect(t.editor.text()).toBe("@");
		} finally {
			setKeybindings(previous);
		}
	});

	it("accepts the open slash completion when Tab also cycles thinking", () => {
		const t = wired({ keys: { "app.thinking.cycle": "tab" } });
		const cycle = vi.fn();
		Object.assign(t.session, { cycleThinkingLevel: cycle });
		t.editor.setText("/");
		t.editor.setAutocomplete(new PromptActionAutocompleteProvider([{ name: "example" }], process.cwd(), []));
		expect(t.editor.completing()).toBe(true);
		t.press("tab");
		expect(t.editor.text()).toBe("/example ");
		expect(cycle).not.toHaveBeenCalled();
	});
});
