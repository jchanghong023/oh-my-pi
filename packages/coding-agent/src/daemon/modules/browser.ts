import { isRecord } from "@oh-my-pi/pi-utils";
import { discoverNativeBrowser } from "../../tools/browser/chrome-native-discovery";
import { BROWSER_PROTOCOL_TIMEOUT_MS, connectNativeBrowser, loadPuppeteer } from "../../tools/browser/launch";
import { cdpTunnel, NativeChromeTransport } from "../../tools/browser/native-transport";
import type { DaemonModule, ModuleTunnel, ModuleUnit } from "../module";

// A rejected or disconnected session must not cause another prompt from a sibling client.
const blocked = new Set<string>();

export const browserModule: DaemonModule = {
	kind: "native-browser",
	version: 1,
	policy: () => ({ hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" }),
	async open(_context, { key, params, scope }) {
		if (
			scope.kind !== "global" ||
			!isRecord(params) ||
			(params.app !== "edge-native" && params.app !== "chrome-native")
		)
			throw new Error("Invalid native browser");
		const app = params.app;
		const found = await discoverNativeBrowser({}, app);
		if (!found || key !== `${app}:${Bun.hash(found.endpoint)}`) throw new Error("Browser endpoint changed");
		if (blocked.has(app) && params.retry !== true) throw new Error("Browser reconnect requires user confirmation");
		return createBrowserUnit(app, found.endpoint);
	},
};

function createBrowserUnit(app: string, endpoint: string): ModuleUnit {
	const controller = new AbortController();
	const exit = Promise.withResolvers<{ reason: string }>();
	const transport = new NativeChromeTransport(endpoint);
	const clients = new Set<ModuleTunnel>();
	function stop() {
		if (controller.signal.aborted) return;
		controller.abort();
		blocked.add(app);
		transport.close();
		for (const tunnel of clients) tunnel.close();
		exit.resolve({ reason: "Browser disconnected" });
	}
	async function connect() {
		try {
			await transport.ready(controller.signal);
			await loadPuppeteer();
			controller.signal.throwIfAborted();
			const browser = await connectNativeBrowser(transport, BROWSER_PROTOCOL_TIMEOUT_MS);
			controller.signal.throwIfAborted();
			transport.browser = browser;
			browser.once("disconnected", stop);
			blocked.delete(app);
		} catch {
			stop();
			throw new Error("Native browser connection not approved or unavailable");
		}
	}
	return {
		label: app,
		pids: () => [],
		busy: () => false,
		ready: connect(),
		exited: exit.promise,
		async stop() {
			stop();
		},
		released(_client, remaining) {
			if (!remaining && !transport.browser) stop();
		},
		async attach(tunnel) {
			const { port1, port2 } = new MessageChannel();
			const detach = await transport.attach(port1);
			clients.add(tunnel);
			const peer = cdpTunnel(tunnel);
			peer.onmessage = message => port2.postMessage(message);
			port2.onmessage = ({ data }) => (data === null ? tunnel.close() : peer.send(data));
			peer.onclose = () => {
				clients.delete(tunnel);
				port2.close();
				detach();
			};
			peer.start();
		},
	};
}
