import type { AsyncJobRunContext } from "../async/job-manager";
import type { ToolSession } from "../tools/registry";
import { normalizeConcurrencyLimit, Semaphore } from "./parallel";
import { cfgTaskMaxConcurrency } from "./settings";
import type { SpawnPermit } from "./spawn-run";

export function taskConcurrencyLimit(session: Pick<ToolSession, "asyncJobManager" | "settings">): number {
	return normalizeConcurrencyLimit(
		session.asyncJobManager?.taskConcurrencyOverride ?? cfgTaskMaxConcurrency.get(session.settings),
	);
}

interface SessionGate {
	gate: Semaphore;
	unwatch?: () => void;
}

const gatesBySession = new WeakMap<object, SessionGate>();

/** Restore and tool launchers share a session manager; nested sessions have their own. */
export function subagentPermit(
	session: Pick<ToolSession, "sessionManager" | "asyncJobManager" | "settings">,
): SpawnPermit & { start: SpawnPermit["admit"] } {
	const key = session.sessionManager ?? session;
	const existing = gatesBySession.get(key);
	const shared: SessionGate = existing ?? { gate: new Semaphore(taskConcurrencyLimit(session)) };
	if (!existing) gatesBySession.set(key, shared);
	const { gate } = shared;
	const manager = session.asyncJobManager;
	const resize = () => gate.resize(taskConcurrencyLimit(session));
	let held = false;
	function acquire(signal: AbortSignal): Promise<void> {
		resize();
		const acquired = gate.acquire(signal);
		if (!gate.hasWaiters) {
			held = !signal.aborted;
			return acquired;
		}
		if (manager) shared.unwatch ??= manager.onJobsChanged(resize);
		return acquired
			.then(() => {
				held = true;
				if (signal.aborted) {
					release();
					signal.throwIfAborted();
				}
			})
			.finally(() => {
				if (!gate.hasWaiters && shared.unwatch) {
					shared.unwatch();
					shared.unwatch = undefined;
				}
			});
	}
	function release(): void {
		if (!held) return;
		held = false;
		resize();
		gate.release();
	}
	function admit(signal: AbortSignal, markRunning: AsyncJobRunContext["markRunning"]): void | Promise<void> {
		signal.throwIfAborted();
		const override = manager?.taskConcurrencyOverride ?? null;
		const limit = normalizeConcurrencyLimit(override ?? cfgTaskMaxConcurrency.get(session.settings));
		// A permit granted before a decrease is not permission to start over
		// the new limit. Requeue it without ever holding a background slot.
		if (limit && gate.inUse > limit) {
			release();
			return acquire(signal).then(() => admit(signal, markRunning));
		}
		const result = markRunning(override);
		if (result === undefined) return;
		return Promise.resolve(result).then(status => (status === "retry" ? admit(signal, markRunning) : undefined));
	}
	const start: SpawnPermit["admit"] = (signal, markRunning) => {
		const ready = acquire(signal);
		return held ? admit(signal, markRunning) : ready.then(() => admit(signal, markRunning));
	};
	return { acquire, admit, release, start };
}
