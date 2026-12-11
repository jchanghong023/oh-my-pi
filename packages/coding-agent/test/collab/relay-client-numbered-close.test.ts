import { afterEach, beforeEach, expect, it } from "bun:test";
import { generateRoomKey, importRoomKey, seal } from "../../src/collab/crypto";
import { packEnvelope } from "../../src/collab/protocol";
import { CollabSocket } from "../../src/collab/relay-client";

const NativeWebSocket = globalThis.WebSocket;
let instances: ScriptedWebSocket[] = [];

class ScriptedWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	binaryType = "arraybuffer";
	bufferedAmount = 0;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onopen: ((event: Event) => void) | null = null;
	readyState = ScriptedWebSocket.CONNECTING;
	sent: unknown[] = [];

	constructor(readonly url: string) {
		instances.push(this);
	}
	send(data: unknown): void {
		this.sent.push(data);
	}
	open(): void {
		this.readyState = ScriptedWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}
	/** Hand a relay message to the socket, synchronously, as the event loop would. */
	deliver(data: unknown): void {
		this.onmessage?.(new MessageEvent("message", { data }));
	}
	addEventListener(): void {}
	ping(): void {}
	terminate(): void {
		this.readyState = ScriptedWebSocket.CLOSED;
	}
	close(): void {
		this.readyState = ScriptedWebSocket.CLOSED;
	}
}

const sockets: CollabSocket[] = [];

beforeEach(() => {
	instances = [];
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: ScriptedWebSocket });
});

afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close();
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NativeWebSocket });
});

it("delivers a frame queued at room close before returning the guest to local", async () => {
	const key = await importRoomKey(generateRoomKey());
	const guest = new CollabSocket({
		wsUrl: "ws://localhost:9333/r/0123456789",
		role: "guest",
		key,
		numberedRoom: true,
	});
	sockets.push(guest);
	const events: string[] = [];
	const closed = Promise.withResolvers<void>();
	guest.onFrame = frame => events.push(`frame:${frame.t}`);
	guest.onClose = (reason, willReconnect) => {
		events.push(`close:${reason}:${willReconnect}`);
		closed.resolve();
	};
	guest.connect();
	const scripted = instances[0]!;
	scripted.open();

	const envelope = packEnvelope(0, await seal(key, { t: "prompt", text: "tail frame" }));
	// Deliver the frame and the room-closed control in one synchronous turn: the
	// frame's receive callback is queued on the chain but cannot run until this
	// turn yields, so the close lands while the frame is still unprocessed.
	scripted.deliver(envelope);
	scripted.deliver(JSON.stringify({ t: "room-closed" }));
	// Sends are frozen from the moment the room closes.
	expect(guest.send({ t: "prompt", text: "too late" })).toBe(false);

	await closed.promise;
	expect(events).toEqual(["frame:prompt", "close:room closed:false"]);
	expect(guest.isOpen).toBe(false);
});
