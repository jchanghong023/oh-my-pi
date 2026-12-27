import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBrowserKind, resolveTernKind, type TernKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { BrowserParams } from "@oh-my-pi/pi-coding-agent/tools/browser/actions";
import { TERMINAL_OWNER_ENV } from "@oh-my-pi/pi-coding-agent/tools/browser/terminal-owner";
import { toolSession } from "../helpers/ucodingagen7";

const ternEnv = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
const tern: TernKind = { kind: "tern", socketPath: "/tmp/tern.sock", pane: 42 };
const cmuxOnly = { CMUX_SOCKET_PATH: "/tmp/cmux.sock" };
const pane = { ...ternEnv, ...cmuxOnly };
const otherOwner = { [TERMINAL_OWNER_ENV]: String(process.pid + 1) };
const occupied = { ...pane, ...otherOwner };
const disabled = { "browser.tern": false };
const relay = { "browser.relay": true };
const cdpUrl = "http://127.0.0.1:9333";
const cdp = { "browser.cdpUrl": cdpUrl };

function select(
	options: Partial<BrowserParams> = {},
	settings: Record<string, unknown> = {},
	env: Record<string, string> = pane,
	taskDepth = 0,
) {
	const session = toolSession("/tmp", {
		taskDepth,
		settings: Settings.isolated({ "browser.webkit": false, "browser.relay": false, ...settings }),
	});
	return resolveBrowserKind({ action: "open", ...options }, session, env);
}

it("requires a daemon socket and numeric pane, and gives the env precedence over settings", () => {
	expect(resolveTernKind(null, ternEnv)).toEqual(tern);
	expect(resolveTernKind(null, { TERN_PANE_SOCKET: tern.socketPath })).toBeNull();
	expect(resolveTernKind(null, { ...ternEnv, TERN_PANE: "pane-1" })).toBeNull();
	expect(resolveTernKind({ settingEnabled: true }, { ...ternEnv, PI_BROWSER_TERN: "0" })).toBeNull();
	expect(resolveTernKind({ settingEnabled: false }, ternEnv)).toBeNull();
	expect(resolveTernKind({ settingEnabled: false }, { ...ternEnv, PI_BROWSER_TERN: "1" })).toEqual(tern);
});

it.each<[string, Partial<BrowserParams>, Record<string, unknown>, Record<string, string>, object]>([
	["wins over cmux by default", {}, {}, pane, tern],
	["keeps Tern for headed:false", { headed: false }, {}, pane, tern],
	["skips Tern with app:own", { app: "own" }, {}, pane, { kind: "headless" }],
	["falls through to cmux when Tern is disabled", {}, disabled, pane, { kind: "cmux" }],
	["adopts a target when Tern is disabled", { target: "github" }, disabled, pane, tern],
	["honors app:own over target", { target: "github", app: "own" }, disabled, pane, { kind: "headless" }],
	["honors explicit app:tern over settings", { app: "tern" }, { ...disabled, ...cdp }, pane, tern],
	["avoids an occupied Tern", {}, {}, occupied, { kind: "headless" }],
	["avoids an occupied cmux", {}, {}, { ...cmuxOnly, ...otherOwner }, { kind: "headless" }],
	["uses Tern for its owner", {}, {}, { ...pane, [TERMINAL_OWNER_ENV]: String(process.pid) }, tern],
	["honors explicit app:tern in an occupied pane", { app: "tern" }, {}, occupied, tern],
	["adopts a target in an occupied pane", { target: "github" }, {}, occupied, tern],
	["honors env-forced Tern in an occupied pane", {}, {}, { ...occupied, PI_BROWSER_TERN: "1" }, tern],
	[
		"honors env-forced cmux in an occupied pane",
		{},
		{},
		{ ...cmuxOnly, ...otherOwner, PI_BROWSER_CMUX: "1" },
		{ kind: "cmux" },
	],
])("%s", async (_, options, settings, env, expected) => {
	expect(await select(options, settings, env)).toMatchObject(expected);
});

it("prefers Tern for new tabs, not when finding or adopting an existing page from a configured browser", async () => {
	expect(await select({}, { ...relay, ...cdp })).toEqual(tern);
	expect(await select({}, cdp)).toEqual(tern);
	for (const options of [{ target: "github" }, { action: "targets" }] as const) {
		expect(await select(options, { ...relay, ...cdp })).toMatchObject({ kind: "relay" });
		expect(await select(options, cdp)).toEqual({ kind: "connected", cdpUrl });
		expect(await select({ ...options, app: "tern" }, cdp)).toEqual(tern);
	}
	expect(await select({ app: "relay" })).toMatchObject({ kind: "relay" });
	expect(await select({}, {}, { ...pane, PI_BROWSER_RELAY: "only" })).toMatchObject({ kind: "relay" });
	expect(await select({}, { ...disabled, ...relay })).toMatchObject({ kind: "relay" });
	expect(await select({}, cdp, occupied)).toMatchObject({ kind: "connected", cdpUrl });
});

it("lists Tern targets implicitly only when the session could select Tern automatically", async () => {
	const options = { action: "targets" } as const;
	expect(await select(options, {}, ternEnv)).toEqual(tern);
	expect(await select(options, disabled, ternEnv)).toMatchObject({ kind: "headless" });
	expect(await select(options, {}, { ...ternEnv, ...otherOwner })).toMatchObject({ kind: "headless" });
	expect(await select(options, {}, { ...ternEnv, PI_BROWSER_TERN: "1" }, 1)).toMatchObject({ kind: "headless" });
	expect(await select({ ...options, app: "tern" }, disabled, ternEnv, 1)).toEqual(tern);
});

it("honors an explicit CDP URL and rejects app:tern outside Tern", async () => {
	expect(await select({ app: cdpUrl })).toEqual({ kind: "connected", cdpUrl });
	await expect(select({ app: "tern" }, {}, {})).rejects.toThrow(/requires running inside a Tern pane/);
});
