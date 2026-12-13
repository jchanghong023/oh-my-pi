import { expect, it } from "bun:test";
import { overlayOpenKeepsCurrent } from "../extension/panel/sessions/index";

const collab = { kind: "collab", id: "room-1" } as const;
const rpc = { kind: "rpc", id: "panel-chat" } as const;

it("keeps the chat the panel shows when that chat owns the opened tab", () => {
	// A collaboration chat working in tab 7 must not be replaced by an older RPC session that still lists it.
	expect(overlayOpenKeepsCurrent(collab, [7, 8], "older-chat", 7)).toBe(true);
	// The worker's owner is authoritative for RPC, even when the panel's stored tabs are stale or empty.
	expect(overlayOpenKeepsCurrent(rpc, [7], "panel-chat", 7)).toBe(true);
	expect(overlayOpenKeepsCurrent(rpc, [8], "panel-chat", 7)).toBe(true);
	expect(overlayOpenKeepsCurrent(rpc, undefined, "panel-chat", 7)).toBe(true);
});

it("opens the tab's owner when it is another chat", () => {
	expect(overlayOpenKeepsCurrent(collab, [8], "older-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(collab, undefined, "older-chat", 7)).toBe(false);
	// A tab another chat took over must move to that chat even if the old chat still lists it.
	expect(overlayOpenKeepsCurrent(rpc, [7], "new-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(rpc, [8], "older-chat", 7)).toBe(false);
	expect(overlayOpenKeepsCurrent(rpc, undefined, "older-chat", undefined)).toBe(false);
	expect(overlayOpenKeepsCurrent(null, undefined, "older-chat", 7)).toBe(false);
});
