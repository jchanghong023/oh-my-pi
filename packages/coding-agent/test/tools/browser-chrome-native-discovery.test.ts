import { expect, it, onTestFinished } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BrowserParams } from "@oh-my-pi/pi-coding-agent/tools/browser/actions";
import { discoverNativeBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/chrome-native-discovery";
import { rejectionOf } from "../helpers/rejection";
import { parseDevToolsActivePort } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	chromiumUserDataDirs,
	stableBrowserUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/chromium-profiles";
import { resolveBrowserKind, resolveNativeDefault } from "@oh-my-pi/pi-coding-agent/tools/browser/select-kind";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/registry";

const browserPath = "/devtools/browser/123abc-456def";

it.each([
	["darwin", ["Library", "Application Support", "Google", "Chrome"]],
	["linux", [".config", "google-chrome"]],
	["win32", ["AppData", "Local", "Google", "Chrome", "User Data"]],
] as const)("reads the stable Chrome profile on %s", (platform, suffix) => {
	const home = path.resolve("test-home");
	expect(stableBrowserUserDataDir("chrome-native", { platform, home })).toBe(path.join(home, ...suffix));
});

it.each(["\n", "\r\n"])("parses the loopback WebSocket from a Chrome port file with %j line endings", newline => {
	expect(parseDevToolsActivePort(`65535${newline}${browserPath}${newline}`)).toBe(
		`ws://127.0.0.1:65535${browserPath}`,
	);
});

it.each([
	"9222",
	"0\n/devtools/browser/id",
	"65536\n/devtools/browser/id",
	"9222@remote.test\n/devtools/browser/id",
	"9222\n/devtools/page/id",
	"9222\n/devtools/browser/",
	"9222\n//remote.test/devtools/browser/id",
	"9222\n/devtools/browser/id?query",
	"9222\n/devtools/browser/id/../other",
])("ignores an invalid port file: %j", file => {
	expect(parseDevToolsActivePort(file)).toBeUndefined();
});

async function chromeFixture() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-native-discovery-"));
	onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
	const locations = { home: root, configHome: root, localAppData: root };
	const dir = stableBrowserUserDataDir("chrome-native", locations)!;
	const env = { HOME: root, XDG_CONFIG_HOME: root, LOCALAPPDATA: root, PI_BROWSER_WEBKIT: "0" };
	let probeBytes = 0;
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data: (_socket, data) => {
				probeBytes += data.byteLength;
			},
		},
	});
	let listening = true;
	const stop = () => {
		listener.stop(true);
		listening = false;
	};
	onTestFinished(() => {
		if (listening) stop();
	});
	const publish = async (userDataDir = dir) => {
		await fs.mkdir(userDataDir, { recursive: true });
		await fs.writeFile(path.join(userDataDir, "DevToolsActivePort"), `${listener.port}\n${browserPath}`);
	};
	const endpoint = `ws://127.0.0.1:${listener.port}${browserPath}`;
	const select = (
		params: BrowserParams,
		settings: Record<string, unknown> = {},
		envOverrides: Record<string, string> = {},
		taskDepth?: number,
	) => {
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(settings),
			taskDepth,
		};
		return resolveBrowserKind(params, session, { ...env, ...envOverrides });
	};
	return {
		locations,
		publish,
		stop,
		select,
		endpoint,
		get probeBytes() {
			return probeBytes;
		},
	};
}

const OPEN = { action: "open" } as const;
const TARGETS = { action: "targets" } as const;

it("locks the system default even with no endpoint, and never chooses a substitute", async () => {
	const fixture = await chromeFixture();
	const env = {
		USERPROFILE: fixture.locations.home,
		HOME: fixture.locations.home,
		LOCALAPPDATA: fixture.locations.localAppData,
	};
	expect(await resolveNativeDefault(undefined, env, async () => "MSEdgeHTM")).toEqual({
		kind: "edge-native",
		endpointLive: false,
		inspectUrl: "edge://inspect/#remote-debugging",
	});
	expect(await resolveNativeDefault(undefined, env, async () => "ChromeHTML")).toEqual({
		kind: "chrome-native",
		endpointLive: false,
		inspectUrl: "chrome://inspect/#remote-debugging",
	});
	await fixture.publish();
	expect(await resolveNativeDefault("edge-native", env, async () => "ChromeHTML")).toMatchObject({
		kind: "edge-native",
		endpointLive: false,
	});
	expect(String(await rejectionOf(resolveNativeDefault(undefined, env, async () => "FirefoxURL")))).toContain(
		"default browser must be",
	);
});

it.each([
	["darwin", ["Library", "Application Support", "Microsoft Edge"]],
	["linux", [".config", "microsoft-edge"]],
	["win32", ["AppData", "Local", "Microsoft", "Edge", "User Data"]],
] as const)("uses the stable Edge profile on %s", (platform, suffix) => {
	const home = path.resolve("test-home");
	expect(stableBrowserUserDataDir("edge-native", { platform, home })).toBe(path.join(home, ...suffix));
});

it("finds Edge without configuration, honors explicit selection and prefers the HTTPS handler when both are live", async () => {
	const fixture = await chromeFixture();
	await fixture.publish(stableBrowserUserDataDir("edge-native", fixture.locations)!);
	expect(await fixture.select(OPEN)).toMatchObject({
		kind: "connected",
		cdpUrl: "edge-native",
		native: { retry: false, endpoint: fixture.endpoint },
	});
	expect(await fixture.select(TARGETS, {}, { OMP_OFFLINE: "1" })).toMatchObject({ cdpUrl: "edge-native" });
	expect(String(await rejectionOf(fixture.select({ ...OPEN, app: "chrome-native" })))).toContain("chrome://inspect");
	await fixture.publish();
	for (const edge of [true, false]) {
		const found = await discoverNativeBrowser(fixture.locations, undefined, async () => edge);
		expect(found?.app).toBe(edge ? "edge-native" : "chrome-native");
	}
	expect(await fixture.select({ ...TARGETS, app: "edge-native" }, { "browser.relay": true })).toMatchObject({
		cdpUrl: "edge-native",
		native: { retry: true },
	});
	expect(await fixture.select({ ...OPEN, app: "chrome-native" })).toMatchObject({ cdpUrl: "chrome-native" });
	fixture.stop();
	expect(String(await rejectionOf(fixture.select({ ...OPEN, app: "edge-native" })))).toContain("edge://inspect");
});

it("discovers Chrome on a later request and falls back when the published port stops listening", async () => {
	const chrome = await chromeFixture();
	const beta = chromiumUserDataDirs(chrome.locations).find(({ browser }) => browser === "Google Chrome Beta")!;
	await chrome.publish(beta.dir);
	expect(await chrome.select(OPEN)).toMatchObject({ kind: "headless" });

	await chrome.publish();
	const discovered = {
		kind: "connected",
		cdpUrl: "chrome-native",
		native: { endpoint: chrome.endpoint, retry: false },
	} as const;
	expect(await chrome.select(TARGETS)).toEqual(discovered);
	expect(await chrome.select(OPEN, {}, { OMP_OFFLINE: "1" })).toEqual(discovered);
	expect(chrome.probeBytes).toBe(0);

	chrome.stop();
	expect(await chrome.select(OPEN)).toMatchObject({ kind: "headless" });
	await expect(chrome.select({ ...TARGETS, app: "chrome-native" })).rejects.toThrow(
		"chrome://inspect/#remote-debugging",
	);
});

it("selects native Chrome explicitly over configured browsers and marks that request as a retry", async () => {
	const chrome = await chromeFixture();
	await chrome.publish();
	expect(await chrome.select({ ...OPEN, app: "chrome-native" }, { "browser.relay": true }, {}, 1)).toEqual({
		kind: "connected",
		cdpUrl: "chrome-native",
		native: { endpoint: chrome.endpoint, retry: true },
	});
});

it("preserves source precedence and does not automatically attach from a subagent or disabled tool", async () => {
	const chrome = await chromeFixture();
	await chrome.publish();
	const cdpUrl = "http://127.0.0.1:9222";
	const relay = { "browser.relay": true, "browser.relayUrl": "http://127.0.0.1:61234" };
	expect(await chrome.select(OPEN, relay)).toEqual({ kind: "relay", cdpUrl: relay["browser.relayUrl"] });
	expect(await chrome.select(TARGETS, { "browser.cdpUrl": cdpUrl })).toEqual({ kind: "connected", cdpUrl });
	expect(await chrome.select(OPEN, {}, { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "1" })).toMatchObject({
		kind: "tern",
	});
	expect(await chrome.select(OPEN, {}, { CMUX_SOCKET_PATH: "/tmp/cmux.sock" })).toMatchObject({ kind: "cmux" });
	for (const app of ["own", "chromium", "auto"]) {
		expect(await chrome.select({ ...OPEN, app })).toMatchObject({ kind: "headless" });
	}
	expect(await chrome.select(OPEN, {}, {}, 1)).toMatchObject({ kind: "headless" });
	expect(await chrome.select(OPEN, { "browser.enabled": false })).toMatchObject({ kind: "headless" });
	expect(await chrome.select(OPEN, relay, { PI_BROWSER_RELAY: "only" })).toMatchObject({ kind: "relay" });
	await expect(chrome.select({ ...OPEN, app: "chrome-native" }, relay, { PI_BROWSER_RELAY: "only" })).rejects.toThrow(
		"has no other browser",
	);
});
