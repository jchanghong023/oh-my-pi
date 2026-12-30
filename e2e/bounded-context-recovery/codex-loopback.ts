// Redirect only at the network boundary, after OMP chooses the official Codex wire encoding.
import "../fork-runtime/network-transport";

const gateway = new URL(process.env.OMP_E2E_CODEX_SOCKET!);
if (gateway.hostname !== "127.0.0.1" || gateway.protocol !== "http:") throw new Error("Expected a loopback gateway");
gateway.protocol = "ws:";
const loopback: ProxyHandler<typeof WebSocket> = {
	construct(Socket, [input, ...options]) {
		const url = new URL(input);
		if (url.origin !== "wss://chatgpt.com") throw new Error("Unexpected WebSocket destination");
		return Reflect.construct(Socket, [new URL(url.pathname + url.search, gateway).href, ...options]);
	},
};
globalThis.WebSocket = new Proxy(globalThis.WebSocket, loopback);
// Reconnects that collect upgrade headers use Bun's evented ws constructor instead of the global.
const key = require.resolve("ws");
const evented = new Proxy(require(key) as typeof WebSocket, loopback);
require.cache[key] = { exports: evented } as NodeJS.Module;
if (require(key) !== evented) throw new Error("Failed to isolate WebSocket upgrades");
