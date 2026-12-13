import { expect, spyOn, test } from "bun:test";
import {
	type FromNativeHost,
	type OverlayCommand,
	type OverlayEvent,
	PANEL_PORT,
	type PanelEvent,
	type PanelRequest,
	type PanelToWorker,
	type ToNativeHost,
	type WorkerToPanel,
} from "../extension/messages";
import { overlayOpenKeepsCurrent } from "../extension/panel/sessions/index";
import { installOverlayEvents, setActivity } from "../extension/worker/overlay-host";
import { PanelHub } from "../extension/worker/panel-hub";
import { RPC_ABORT_LINE, RpcSessions } from "../extension/worker/rpc-sessions";
import { preserveChrome } from "./helpers/Ubrowserrel1";

type StopOffer = Extract<PanelEvent, { event: "overlay"; action: "stop" }>;

/** A connected panel port with its own window and active chat. */
function connectPanel(hub: PanelHub, windowId: number, onStop: (event: StopOffer) => void = () => {}) {
	const events: PanelEvent[] = [];
	const replies = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
	let receive!: (frame: PanelToWorker) => void;
	let nextId = 0;
	hub.accept({
		name: PANEL_PORT,
		onMessage: {
			addListener: (listener: typeof receive) => {
				receive = listener;
			},
		},
		onDisconnect: { addListener: () => {} },
		postMessage(frame: WorkerToPanel) {
			if (frame.kind === "event") {
				const { event } = frame;
				events.push(event);
				if (event.event === "overlay" && event.action === "stop") onStop(event);
			} else {
				const reply = replies.get(frame.id);
				replies.delete(frame.id);
				if (frame.ok) reply?.resolve(frame.result);
				else reply?.reject(new Error(frame.error));
			}
		},
	} as unknown as chrome.runtime.Port);
	receive({ kind: "hello", windowId });
	return {
		events,
		request(request: PanelRequest): Promise<unknown> {
			const id = ++nextId;
			const reply = Promise.withResolvers<unknown>();
			replies.set(id, reply);
			receive({ kind: "request", id, request });
			return reply.promise;
		},
	};
}

test("Stop follows RPC and collab owners across windows without granting the destination panel control", async () => {
	const restoreChrome = preserveChrome();
	const sent: ToNativeHost[][] = [];
	const windows: number[] = [];
	let ack = Promise.withResolvers<{ tabId: number; delivered: boolean }>();
	let offered = Promise.withResolvers<StopOffer>();
	let onOverlay!: (
		event: OverlayEvent,
		sender: { id: string; tab: { id: number; windowId: number } },
		respond: () => void,
	) => void;
	Reflect.set(globalThis, "chrome", {
		runtime: {
			id: "test-extension",
			onMessage: {
				addListener: (listener: typeof onOverlay) => {
					onOverlay = listener;
				},
			},
			connectNative: () => {
				const frames: ToNativeHost[] = [];
				sent.push(frames);
				let receive!: (frame: FromNativeHost) => void;
				return {
					onMessage: {
						addListener: (listener: typeof receive) => {
							receive = listener;
						},
					},
					onDisconnect: { addListener: () => {} },
					postMessage: (frame: ToNativeHost) => {
						frames.push(frame);
						if (frame.t === "open") queueMicrotask(() => receive({ t: "ready", pid: 1 }));
					},
					disconnect: () => {},
				};
			},
		},
		storage: { session: { get: async () => ({}), set: async () => {} } },
		sidePanel: {
			open: async ({ windowId }: { windowId: number }) => {
				windows.push(windowId);
			},
		},
		tabs: {
			get: async () => ({ groupId: -1 }),
			sendMessage: async (tabId: number, command: OverlayCommand) => {
				if (command.op === "stopAck") ack.resolve({ tabId, delivered: command.delivered });
				return true;
			},
		},
	});
	const sessions = new RpcSessions(
		() => {},
		() => {},
	);
	try {
		const hub = new PanelHub(() => {});
		const overlay = installOverlayEvents(sessions, hub);
		hub.handle("acceptOverlayStop", (request, port) => overlay.acceptStop(request, port));
		const driver = connectPanel(hub, 2, event => offered.resolve(event));
		const distractor = connectPanel(hub, 3);
		// The tab has moved from 2 to 3, but the panel driving its chat stayed in window 2.
		const click = (event: Omit<OverlayEvent, "omp">, id = 7) =>
			onOverlay({ omp: "overlay-event", ...event }, { id: "test-extension", tab: { id, windowId: 3 } }, () => {});
		const old = await sessions.open({ cwd: "old", title: "Old", tabIds: [7, 8] });
		click({ op: "open" });
		const current = await sessions.open({ cwd: "new", title: "New", tabIds: [9, 7] });
		await driver.request({ op: "setOverlayStopTarget", target: { kind: "rpc", sessionKey: current.sessionKey } });
		await distractor.request({ op: "setOverlayStopTarget", target: { kind: "rpc", sessionKey: old.sessionKey } });
		const rpcOwner = { kind: "rpc", sessionKey: current.sessionKey } as const;
		await setActivity(7, { state: "working", session: "New", canStop: true, owner: rpcOwner });
		click({ op: "stop", owner: rpcOwner });

		expect(await overlay.takeOpen(2)).toBeNull();
		expect((await overlay.takeOpen(3))?.sessionKey).toBe(current.sessionKey);
		expect(await overlay.takeOpen(3)).toBeNull();

		const stale = await offered.promise;
		expect(stale.owner).toMatchObject({ kind: "rpc", sessionKey: current.sessionKey });
		if (stale.owner.kind !== "rpc") throw new Error("Expected an RPC Stop offer");
		const expired = {
			op: "acceptOverlayStop",
			token: stale.owner.token,
			sessionKey: current.sessionKey,
			commandId: "stale-panel",
		} as const;
		expect(await distractor.request(expired)).toBe(false);
		expect(await ack.promise).toEqual({ tabId: 7, delivered: true });
		expect(await driver.request(expired)).toBe(false);

		ack = Promise.withResolvers();
		offered = Promise.withResolvers();
		click({ op: "stop", owner: rpcOwner });
		const rightful = await offered.promise;
		expect(rightful.owner).toMatchObject({ kind: "rpc", sessionKey: current.sessionKey });
		if (rightful.owner.kind !== "rpc") throw new Error("Expected an RPC Stop offer");
		const accepted = { ...expired, token: rightful.owner.token, commandId: "rightful-panel" };
		expect(await driver.request(accepted)).toBe(true);
		expect(await driver.request(accepted)).toBe(false);
		expect(await ack.promise).toEqual({ tabId: 7, delivered: true });

		const stopCommands = (frames: ToNativeHost[]) =>
			frames.flatMap(frame => {
				if (frame.t !== "rpc") return [];
				const command = JSON.parse(frame.line) as { type: string; id?: string };
				return command.type === "abort" || command.type === "abort_and_restore_queue" ? [command] : [];
			});
		expect(old.tabIds).toEqual([8]);
		expect(stopCommands(sent[0])).toEqual([]);
		expect(stopCommands(sent[1])).toEqual([
			JSON.parse(RPC_ABORT_LINE),
			{ type: "abort_and_restore_queue", id: "rightful-panel" },
		]);
		expect(windows).toEqual([3]);
		const open = { event: "overlay", windowId: 3, tabId: 7, action: "open" } satisfies PanelEvent;
		expect(driver.events[0]).toEqual(open);
		expect(distractor.events).toEqual([open]);

		await driver.request({
			op: "setOverlayStopTarget",
			target: { kind: "collab", sessionKey: "driver", tabIds: [17] },
		});
		await distractor.request({
			op: "setOverlayStopTarget",
			target: { kind: "collab", sessionKey: "distractor", tabIds: [18] },
		});
		const collabOwner = { kind: "collab", sessionKey: "driver" } as const;
		await setActivity(17, {
			state: "working",
			session: "Driver",
			canStop: true,
			owner: collabOwner,
		});
		ack = Promise.withResolvers();
		offered = Promise.withResolvers();
		click({ op: "stop", owner: collabOwner }, 17);
		expect(await offered.promise).toEqual({
			event: "overlay",
			action: "stop",
			tabId: 17,
			owner: { kind: "collab", sessionKey: "driver" },
		});
		expect(await ack.promise).toEqual({ tabId: 17, delivered: true });
		expect(distractor.events).toEqual([open]);

		await driver.request({ op: "setOverlayStopTarget", target: null });
		ack = Promise.withResolvers();
		click({ op: "stop", owner: collabOwner }, 17);
		expect(await ack.promise).toEqual({ tabId: 17, delivered: false });

		// The panel missed this click. A later boot in the same window must choose normally.
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			click({ op: "open" });
			clock.mockReturnValue(now + 60_000);
			expect(await overlay.takeOpen(3)).toBeNull();
		} finally {
			clock.mockRestore();
		}
	} finally {
		const sessionKeys = (await sessions.list()).map(session => session.sessionKey);
		for (const key of sessionKeys) await sessions.close(key);
		restoreChrome();
	}
});

const collab = { kind: "collab", id: "room-1" } as const;
const rpc = { kind: "rpc", id: "panel-chat" } as const;

test("an overlay Open keeps the chat the panel shows when that chat owns the tab", () => {
	// A collaboration chat working in tab 7 must not be replaced by an older RPC session that still lists it.
	expect(overlayOpenKeepsCurrent(collab, [7, 8], "older-chat", 7)).toBe(true);
	// The worker's owner is authoritative for RPC, even when the panel's stored tabs are stale or empty.
	expect(overlayOpenKeepsCurrent(rpc, [7], "panel-chat", 7)).toBe(true);
	expect(overlayOpenKeepsCurrent(rpc, [8], "panel-chat", 7)).toBe(true);
	expect(overlayOpenKeepsCurrent(rpc, undefined, "panel-chat", 7)).toBe(true);
});

test("an overlay Open moves to the tab's owner when it is another chat", () => {
	expect(overlayOpenKeepsCurrent(collab, [8], "older-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(collab, undefined, "older-chat", 7)).toBe(false);
	// A tab another chat took over must move to that chat even if the old chat still lists it.
	expect(overlayOpenKeepsCurrent(rpc, [7], "new-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(rpc, [8], "older-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(rpc, undefined, "older-chat", undefined)).toBe(false);
	expect(overlayOpenKeepsCurrent(null, undefined, "older-chat", 7)).toBe(false);
});
