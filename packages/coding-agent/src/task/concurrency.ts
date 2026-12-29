import type { ToolSession } from "../tools/registry";
import { normalizeConcurrencyLimit, Semaphore } from "./parallel";
import { cfgTaskMaxConcurrency } from "./settings";
import type { SpawnPermit } from "./spawn-run";

export function taskConcurrencyLimit(session: Pick<ToolSession, "asyncJobManager" | "settings">): number {
	return normalizeConcurrencyLimit(
		session.asyncJobManager?.taskConcurrencyOverride ?? cfgTaskMaxConcurrency.get(session.settings),
	);
}

interface SessionPermit extends SpawnPermit {
	readonly availableSlots: number;
}

const permitsBySession = new WeakMap<object, SessionPermit>();

/** Restore and tool launchers share a session manager; nested sessions have their own. */
export function subagentPermit(
	session: Pick<ToolSession, "sessionManager" | "asyncJobManager" | "settings">,
): SessionPermit {
	const key = session.sessionManager ?? session;
	const existing = permitsBySession.get(key);
	if (existing) return existing;
	const manager = session.asyncJobManager;
	const gate = new Semaphore(taskConcurrencyLimit(session));
	const resize = () => gate.resize(taskConcurrencyLimit(session));
	let unwatch: (() => void) | undefined;
	const permit: SessionPermit = {
		get availableSlots() {
			resize();
			return gate.availableSlots;
		},
		acquire(signal) {
			resize();
			const acquired = gate.acquire(signal);
			if (!gate.hasWaiters || !manager) return acquired;
			unwatch ??= manager.onJobsChanged(resize);
			return acquired.finally(() => {
				if (gate.hasWaiters) return;
				unwatch?.();
				unwatch = undefined;
			});
		},
		release() {
			resize();
			gate.release();
		},
	};
	permitsBySession.set(key, permit);
	return permit;
}
