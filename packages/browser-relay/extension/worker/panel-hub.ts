/**
 * The worker's side of every open side panel: one `chrome.runtime` port per panel ({@link PANEL_PORT}), request
 * routing to the handlers feature modules register, and event broadcast.
 */
import {
	type OverlayStopTarget,
	PANEL_PORT,
	type PanelEvent,
	type PanelHandler,
	type PanelRequest,
	type PanelRequestOp,
	type PanelToWorker,
	type WorkerToPanel,
} from "../messages";

/** Narrows a panel request to the one op a handler serves. */
function isOp<Op extends PanelRequestOp>(request: PanelRequest, op: Op): request is Extract<PanelRequest, { op: Op }> {
	return request.op === op;
}

/** Connected side panels and the request handlers that serve them. */
export class PanelHub {
	/** Each connected panel's window; null until its `hello`. */
	readonly #ports = new Map<chrome.runtime.Port, number | null>();
	readonly #stopTargets = new Map<chrome.runtime.Port, OverlayStopTarget>();
	readonly #handlers = new Map<PanelRequestOp, (request: PanelRequest, port: chrome.runtime.Port) => Promise<unknown>>();
	readonly #onHello: (port: chrome.runtime.Port, windowId: number) => void;

	/** `onHello` runs once per panel after it named its window, e.g. to send it the current state. */
	constructor(onHello: (port: chrome.runtime.Port, windowId: number) => void) {
		this.#onHello = onHello;
		this.handle("setOverlayStopTarget", async ({ target }, port) => {
			this.#stopTargets.delete(port);
			if (target && this.#ports.has(port)) this.#stopTargets.set(port, target);
		});
	}

	/** Serve a panel request op; one handler per op. */
	handle<Op extends PanelRequestOp>(op: Op, handler: PanelHandler<Op>): void {
		if (this.#handlers.has(op)) throw new Error(`panel request ${op} already has a handler`);
		this.#handlers.set(op, (request, port) =>
			isOp(request, op) ? handler(request, port) : Promise.reject(new Error(`misrouted panel request ${request.op}`)),
		);
	}

	/** Broadcast to every connected panel. */
	emit(event: PanelEvent): void {
		for (const port of this.#ports.keys()) send(port, { kind: "event", event });
	}

	/** Send one event to one panel; false when the port has gone away. */
	emitTo(port: chrome.runtime.Port, event: PanelEvent): boolean {
		return this.#ports.has(port) && send(port, { kind: "event", event });
	}

	/** Find the most recent eligible panel, using the RPC registry's owner when there is one. */
	stopPanel(
		tabId: number,
		rpcSessionKey: string | undefined,
	): { port: chrome.runtime.Port; sessionKey: string } | undefined {
		let matchPort: chrome.runtime.Port | undefined;
		let matchKey: string | undefined;
		for (const [port, target] of this.#stopTargets) {
			const matches =
				rpcSessionKey === undefined
					? target.kind === "collab" && target.tabIds.includes(tabId)
					: target.kind === "rpc" && target.sessionKey === rpcSessionKey;
			if (!matches) continue;
			matchPort = port;
			matchKey = target.sessionKey;
		}
		return matchPort && matchKey !== undefined ? { port: matchPort, sessionKey: matchKey } : undefined;
	}

	showsRpcSession(port: chrome.runtime.Port, sessionKey: string): boolean {
		const target = this.#stopTargets.get(port);
		return target?.kind === "rpc" && target.sessionKey === sessionKey;
	}

	/** Whether a panel is open in `windowId`. */
	hasPanel(windowId: number): boolean {
		for (const panelWindow of this.#ports.values()) if (panelWindow === windowId) return true;
		return false;
	}

	/** Accept `port` when it is a panel's. */
	accept(port: chrome.runtime.Port): void {
		if (port.name !== PANEL_PORT) return;
		this.#ports.set(port, null);
		port.onMessage.addListener((frame: PanelToWorker) => {
			if (frame.kind === "hello") {
				this.#ports.set(port, frame.windowId);
				this.#onHello(port, frame.windowId);
				return;
			}
			void this.#serve(port, frame.id, frame.request);
		});
		port.onDisconnect.addListener(() => {
			this.#ports.delete(port);
			this.#stopTargets.delete(port);
		});
	}

	async #serve(port: chrome.runtime.Port, id: number, request: PanelRequest): Promise<void> {
		const handler = this.#handlers.get(request.op);
		try {
			if (!handler) throw new Error(`no handler for panel request ${request.op}`);
			const result = await handler(request, port);
			send(port, { kind: "response", id, ok: true, result });
		} catch (error) {
			send(port, { kind: "response", id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	}
}

/** Post to a panel that may have closed meanwhile. */
function send(port: chrome.runtime.Port, frame: WorkerToPanel): boolean {
	try {
		port.postMessage(frame);
		return true;
	} catch {
		return false;
	}
}
