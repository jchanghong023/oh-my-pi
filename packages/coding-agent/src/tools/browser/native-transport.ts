import type { Browser, ConnectionTransport } from "puppeteer-core";
import type { ModuleTunnel } from "../../daemon/module";
import type { DaemonTunnel } from "../../daemon/protocol";
import { encodeJsonFrame, MessageFramer } from "../../jsonrpc/message-framing";
import { ToolError } from "../tool-errors";
import { browserConnection } from "./launch";

/** A daemon tunnel carries complete CDP messages, not necessarily one per read. */
export function cdpTunnel(tunnel: ModuleTunnel | DaemonTunnel): ConnectionTransport & { start(): void } {
	const framer = new MessageFramer(Buffer.alloc(0));
	const transport: ConnectionTransport & { start(): void } = {
		send(message) {
			tunnel.send(encodeJsonFrame(message));
		},
		close() {
			tunnel.close();
		},
		start() {
			tunnel.start(
				chunk => {
					try {
						framer.push(chunk);
						for (const msg of framer.drain(() => tunnel.close())) transport.onmessage?.(msg);
					} catch {
						tunnel.close();
					}
				},
				() => transport.onclose?.(),
			);
		},
	};
	return transport;
}

/** Chrome prompts per socket. Each Puppeteer worker gets its own browser session on that socket.
 * Flattened CDP routes replies by sessionId; command ids are local to each session. */
export class NativeChromeTransport implements ConnectionTransport {
	onmessage?: (message: string) => void;
	onclose?: () => void;
	readonly #socket: WebSocket | ConnectionTransport;
	readonly #routes = new Map<string, MessagePort>();
	readonly #roots = new Map<MessagePort, string>();
	browser?: Browser;

	constructor(endpoint: string | ConnectionTransport) {
		if (typeof endpoint === "string") {
			const socket = new WebSocket(endpoint);
			socket.onmessage = event => this.#receive(event.data);
			this.#socket = socket;
		} else {
			endpoint.onmessage = message => this.#receive(message);
			this.#socket = endpoint;
		}
		this.#socket.onclose = () => {
			for (const port of this.#roots.keys()) port.postMessage(null);
			this.#routes.clear();
			this.#roots.clear();
			this.onclose?.();
		};
	}

	async ready(signal: AbortSignal): Promise<void> {
		const socket = this.#socket;
		if (!(socket instanceof WebSocket)) throw new Error("Expected a browser socket");
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const failed = () => reject(new ToolError("Chrome did not approve the connection or stopped listening."));
		socket.onopen = () => resolve();
		socket.onerror = failed;
		this.onclose = failed;
		signal.addEventListener("abort", failed, { once: true });
		try {
			signal.throwIfAborted();
			await promise;
		} finally {
			signal.removeEventListener("abort", failed);
			socket.onopen = socket.onerror = null;
			this.onclose = undefined;
		}
	}

	send(message: string): void {
		this.#socket.send(message);
	}

	close(): void {
		this.#socket.close();
	}

	async attach(port: MessagePort): Promise<() => void> {
		if (!this.browser?.connected) throw new ToolError("Browser disconnected");
		const connection = browserConnection(this.browser);
		const { sessionId } = await connection.send("Target.attachToBrowserTarget");
		this.#roots.set(port, sessionId);
		this.#routes.set(sessionId, port);
		port.onmessage = ({ data }) => {
			let command;
			try {
				command = JSON.parse(data);
			} catch {
				port.postMessage(null);
				return;
			}
			if (!command || typeof command.method !== "string") {
				port.postMessage(null);
				return;
			}
			if (!command.sessionId) command.sessionId = sessionId;
			else if (this.#routes.get(command.sessionId) !== port) {
				port.postMessage(
					JSON.stringify({
						id: command.id,
						sessionId: command.sessionId,
						error: { code: -32001, message: "Session closed" },
					}),
				);
				return;
			}
			this.send(JSON.stringify(command));
		};
		return () => {
			port.close();
			if (!this.#roots.delete(port)) return;
			for (const [id, owner] of this.#routes) if (owner === port) this.#routes.delete(id);
			void connection.send("Target.detachFromTarget", { sessionId }).catch(() => {});
		};
	}

	#receive(message: string): void {
		if (this.#roots.size || message.includes("Target.attachedToTarget")) {
			const event = JSON.parse(message);
			// The child owns this browser session; the parent's target manager
			// must not issue its own auto-attach commands into the child's stream.
			if (
				!event.sessionId &&
				event.method === "Target.attachedToTarget" &&
				event.params.targetInfo.type === "browser"
			)
				return;
			const port = this.#routes.get(event.sessionId);
			if (port) {
				if (event.method === "Target.attachedToTarget") this.#routes.set(event.params.sessionId, port);
				if (event.method === "Target.detachedFromTarget") this.#routes.delete(event.params.sessionId);
				if (event.sessionId === this.#roots.get(port)) {
					delete event.sessionId;
					message = JSON.stringify(event);
				}
				port.postMessage(message);
				return;
			}
			if (event.method === "Target.detachedFromTarget") this.#routes.get(event.params.sessionId)?.postMessage(null);
		}
		this.onmessage?.(message);
	}
}
