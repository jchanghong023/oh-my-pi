import { $ } from "bun";
import { windowsSystemProgram } from "../../utils/windows-system-program";
import * as net from "node:net";
import * as path from "node:path";
import { parseDevToolsActivePort } from "./launch";
import { type ChromiumLocations, stableBrowserUserDataDir } from "./relay/chromium-profiles";

export type NativeApp = "chrome-native" | "edge-native";

export function nativeBrowserName(app: string): string {
	return app === "edge-native" ? "Edge" : "Chrome";
}

export function nativeDebugPage(app: string): string {
	return `${nativeBrowserName(app).toLowerCase()}://inspect/#remote-debugging`;
}

// Query OS preferences only if both browsers have live endpoints.
async function prefersEdge(): Promise<boolean> {
	if (process.platform === "win32") {
		const key = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice";
		const result = await $`${windowsSystemProgram("reg.exe")} query ${key} /v ProgId`.quiet().nothrow();
		return /\bMSEdgeHTM\b/i.test(result.text());
	}
	if (process.platform === "darwin") {
		const result = await $`/usr/bin/defaults read com.apple.LaunchServices/com.apple.launchservices.secure LSHandlers`
			.quiet()
			.nothrow();
		return result
			.text()
			.split("}")
			.some(
				entry =>
					/LSHandlerURLScheme = "?https"?;/.test(entry) &&
					/LSHandlerRoleAll = "com\.microsoft\.edgemac";/i.test(entry),
			);
	}
	const result = await $`xdg-mime query default x-scheme-handler/https`.quiet().nothrow();
	return result.text().trim() === "microsoft-edge.desktop";
}

const LISTENER_PROBE_TIMEOUT_MS = 250;

export async function discoverNativeBrowser(
	locations: ChromiumLocations,
	requested?: NativeApp,
	preferEdge = prefersEdge,
) {
	if (requested) {
		const endpoint = await readEndpoint(requested, locations);
		return endpoint ? { app: requested, endpoint } : undefined;
	}
	const [chrome, edge] = await Promise.all([
		readEndpoint("chrome-native", locations),
		readEndpoint("edge-native", locations),
	]);
	if (edge && (!chrome || (await preferEdge()))) return { app: "edge-native", endpoint: edge } as const;
	return chrome ? ({ app: "chrome-native", endpoint: chrome } as const) : undefined;
}

async function readEndpoint(app: NativeApp, locations: ChromiumLocations): Promise<string | undefined> {
	const dir = stableBrowserUserDataDir(app, locations);
	if (!dir) return undefined;
	const published = await Bun.file(path.join(dir, "DevToolsActivePort"))
		.text()
		.catch(() => undefined);
	if (published === undefined) return undefined;
	const endpoint = parseDevToolsActivePort(published);
	if (!endpoint) return undefined;
	return (await hasLoopbackListener(Number(new URL(endpoint).port || 80))) ? endpoint : undefined;
}

function hasLoopbackListener(port: number): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = net.createConnection({ host: "127.0.0.1", port });
	const finish = (listening: boolean) => {
		socket.destroy();
		resolve(listening);
	};
	socket.once("connect", () => finish(true));
	socket.once("error", () => finish(false));
	socket.setTimeout(LISTENER_PROBE_TIMEOUT_MS, () => finish(false));
	return promise;
}
