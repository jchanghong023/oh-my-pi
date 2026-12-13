/**
 * Factories for the two {@link PanelSession} sources: a collab guest of a running omp, and a worker-owned
 * `omp --mode rpc` session behind the native host. Also decides whether an overlay Open keeps the chat the panel
 * already shows.
 */
import type { RpcSessionInfo } from "../../messages";
import type { PanelSession, PanelWorker } from "../session";
import { CollabPanelSession } from "./collab";
import { RpcPanelSession } from "./rpc";

/** Joins the collab room behind a control `link` as `displayName`. @throws Error when the link does not parse. */
export function openCollabSession(link: string, displayName: string): PanelSession {
	return new CollabPanelSession(link, displayName);
}

/** Attaches to the rpc session `info` names, rebuilding its transcript so far. */
export function openRpcSession(worker: PanelWorker, info: RpcSessionInfo): PanelSession {
	return new RpcPanelSession(worker, info);
}

/**
 * Whether a page overlay's Open in `tabId` already lands on the chat the panel shows. The worker resolves the tab's
 * RPC owner, so an RPC chat stays only when the worker names it; a collaboration chat has no RPC owner there and
 * keeps the tab it lists instead of being replaced by an older RPC session that still lists the same tab.
 */
export function overlayOpenKeepsCurrent(
	current: { readonly kind: "collab" | "rpc"; readonly id: string } | null,
	conversationTabIds: readonly number[] | undefined,
	ownerSessionKey: string,
	tabId: number | undefined,
): boolean {
	if (current === null) return false;
	if (current.kind === "rpc") return current.id === ownerSessionKey;
	return tabId !== undefined && (conversationTabIds?.includes(tabId) ?? false);
}
