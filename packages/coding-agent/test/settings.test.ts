import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

// These cases defend the clears the merged layer cannot express: a runtime null
// tombstone (a higher record would hide a whole-map clear) and a project null with
// nothing below it (projectLayerForMerge deletes it). Both must stay distinguishable
// from "absent" so process defaults never resurrect them. Ordinary assigned/absent
// precedence is covered by the preset and persistence tests.
describe("Settings model role clears", () => {
	let state: SettingsTestState | undefined;

	beforeEach(() => {
		state = beginSettingsTest();
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
	});

	it("never resurrects an installed process default over an explicit runtime null", () => {
		const settings = Settings.isolated({ modelRoles: { smol: null } });
		const dispose = settings.installModelRoleDefaults({ smol: "proc/default" });
		try {
			expect(settings.getModelRole("smol")).toBeUndefined();
			expect(Object.hasOwn(settings.getModelRoles(), "smol")).toBe(false);
		} finally {
			dispose();
		}
	});

	it("falls a project-level null back to global", () => {
		const settings = Settings.isolated();
		settings.setModelRole("smol", "anthropic/global");
		settings.clearProjectModelRole("smol");
		expect(settings.getModelRole("smol")).toBe("anthropic/global");
		expect(settings.getModelRoleProvenance("smol")).toBe("global");
	});

	it("keeps a project-level null with nothing below it cleared", () => {
		const settings = Settings.isolated();
		const dispose = settings.installModelRoleDefaults({ smol: "proc/default" });
		try {
			settings.clearProjectModelRole("smol");
			expect(settings.getModelRole("smol")).toBeUndefined();
		} finally {
			dispose();
		}
	});

	it("keeps a whole-map modelRoles non-record cleared", () => {
		const settings = Settings.isolated({ modelRoles: null });
		const dispose = settings.installModelRoleDefaults({ smol: "proc/default" });
		try {
			expect(settings.getModelRole("smol")).toBeUndefined();
			expect(Object.hasOwn(settings.getModelRoles(), "smol")).toBe(false);
		} finally {
			dispose();
		}
	});
});
