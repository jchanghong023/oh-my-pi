import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

// These cases defend the clears the merged layer cannot express: a runtime null
// tombstone (a higher record would hide a whole-map clear) and a project null with
// nothing below it (projectLayerForMerge deletes it). Both must stay distinguishable
// from "absent" so process defaults never resurrect them. Ordinary assigned/absent
// precedence is covered by the preset and persistence tests.
describe("Settings model role clears", () => {
	it.each([
		{ scope: "role", modelRoles: { smol: null } },
		{ scope: "whole map", modelRoles: null },
	])("does not restore a process default over a runtime null ($scope)", ({ modelRoles }) => {
		const settings = Settings.isolated({ modelRoles });
		settings.installModelRoleDefaults({ smol: "proc/default" });
		expect(settings.getModelRole("smol")).toBeUndefined();
		expect(Object.hasOwn(settings.getModelRoles(), "smol")).toBe(false);
	});

	it("keeps a project-level null with nothing below it cleared", () => {
		const settings = Settings.isolated();
		settings.installModelRoleDefaults({ smol: "proc/default" });
		settings.clearProjectModelRole("smol");
		expect(settings.getModelRole("smol")).toBeUndefined();
	});
});
