import type { ToolSession } from "../tools/registry";
import { normalizeConcurrencyLimit, Semaphore } from "./parallel";
import { cfgTaskMaxConcurrency } from "./settings";
import type { SpawnPermit } from "./spawn-run";

export function taskConcurrencyLimit(session: Pick<ToolSession, "asyncJobManager" | "settings">): number {
	return normalizeConcurrencyLimit(
		session.asyncJobManager?.taskConcurrencyOverride ?? cfgTaskMaxConcurrency.get(session.settings),
	);
}

const permitsBySession = new WeakMap<ToolSession, SpawnPermit>();

/** A ToolSession is shared by its launchers; nested sessions retain their own gate. */
export function subagentPermit(session: ToolSession): SpawnPermit {
	const existing = permitsBySession.get(session);
	if (existing) return existing;
	const manager = session.asyncJobManager;
	const gate = new Semaphore(taskConcurrencyLimit(session));
	const resize = () => gate.resize(taskConcurrencyLimit(session));
	let unwatch: (() => void) | undefined;
	const permit: SpawnPermit = {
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
	permitsBySession.set(session, permit);
	return permit;
}
