import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MENTIONABLE_PRELUDES, switchPrelude } from "@oh-my-pi/pi-coding-agent/eval/mentionable-preludes";
import { getEnabledEvalPreludes } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { invokeBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/actions";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { cfgBrowserEnabled } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";
import { withEnv } from "../helpers/Ucodingagen4";

function browserMentionable() {
	const prelude = MENTIONABLE_PRELUDES.find(candidate => candidate.name === "browser");
	if (!prelude) throw new Error("Expected the browser mentionable prelude");
	return prelude;
}

function browserDefinition(settings: Settings) {
	return createBrowserPreludeDefinition({ settings } as ToolSession, {
		invoke: async () => ({ content: [] }),
	});
}

function browserSession(settings: Settings): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};
}

describe("browser admission in company intranet mode", () => {
	it.each([
		["enabled", true, true],
		["disabled", false, false],
	] as const)("follows browser.enabled when %s in intranet mode", async (_name, enabled, expected) => {
		await withEnv({ OMP_OFFLINE: "1" }, () => {
			const settings = Settings.isolated({ "browser.enabled": enabled });
			const definition = browserDefinition(settings);
			expect(cfgBrowserEnabled.get(settings)).toBe(enabled);
			expect(definition.enabled?.()).toBe(expected);
			expect(getEnabledEvalPreludes([definition]).map(prelude => prelude.name)).toEqual(expected ? ["browser"] : []);
		});
	});

	it("switches the browser prelude on from a mention in intranet mode", async () => {
		await withEnv({ OMP_OFFLINE: "1" }, () => {
			const settings = Settings.isolated({ "browser.enabled": false });
			const host = {
				settings,
				getEvalPreludes: () => getEnabledEvalPreludes([browserDefinition(settings)]),
			};
			expect(host.getEvalPreludes()).toEqual([]);
			expect(switchPrelude(host, browserMentionable(), true)).toBe(true);
			expect(cfgBrowserEnabled.get(settings)).toBe(true);
			expect(host.getEvalPreludes().map(prelude => prelude.name)).toEqual(["browser"]);
		});
	});

	it("switches the browser prelude off from a mention in intranet mode", async () => {
		await withEnv({ OMP_OFFLINE: "1" }, () => {
			const settings = Settings.isolated({ "browser.enabled": true });
			const host = {
				settings,
				getEvalPreludes: () => getEnabledEvalPreludes([browserDefinition(settings)]),
			};
			expect(switchPrelude(host, browserMentionable(), false)).toBe(true);
			expect(cfgBrowserEnabled.get(settings)).toBe(false);
			expect(host.getEvalPreludes()).toEqual([]);
		});
	});

	it("admits browser execution in intranet mode", async () => {
		await withEnv({ OMP_OFFLINE: "1" }, async () => {
			const settings = Settings.isolated({ "browser.enabled": true });
			const session = browserSession(settings);
			const result = await invokeBrowser(session, { action: "tabs" }, { session, toolCallId: "intranet-tabs" });
			expect(Array.isArray((result.details as { value?: unknown } | undefined)?.value)).toBe(true);
		});
	});

	it("still switches the browser prelude on from a mention in ordinary mode", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, () => {
			const settings = Settings.isolated({ "browser.enabled": false });
			const host = {
				settings,
				getEvalPreludes: () => getEnabledEvalPreludes([browserDefinition(settings)]),
			};
			expect(switchPrelude(host, browserMentionable(), true)).toBe(true);
			expect(cfgBrowserEnabled.get(settings)).toBe(true);
			expect(host.getEvalPreludes().map(prelude => prelude.name)).toEqual(["browser"]);
		});
	});
});
