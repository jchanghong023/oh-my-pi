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
		["on in intranet mode", "1", true],
		["off in intranet mode", "1", false],
		["on in ordinary mode", undefined, true],
	] as const)("switches the browser prelude %s from a mention", async (_scenario, offline, enabled) => {
		await withEnv({ OMP_OFFLINE: offline }, () => {
			const settings = Settings.isolated({ "browser.enabled": !enabled });
			const host = {
				settings,
				getEvalPreludes: () => getEnabledEvalPreludes([browserDefinition(settings)]),
			};
			expect(switchPrelude(host, browserMentionable(), enabled)).toBe(true);
			expect(cfgBrowserEnabled.get(settings)).toBe(enabled);
			expect(host.getEvalPreludes().map(prelude => prelude.name)).toEqual(enabled ? ["browser"] : []);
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
});
