import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { GoalModeState } from "../../goals/state";
import type { AgentSession } from "../../session/agent-session";

/** One in-memory chain. Identity, not objective text, fences late completions and starts. */
interface GoalBatch {
	readonly autopilot: boolean;
	readonly epoch: number;
	readonly items: string[];
	readonly unsubscribe: () => void;
	owner: string;
	phase: "running" | "ready" | "starting" | "failed";
	failure?: string;
}

type CommandResult =
	| { kind: "list"; items: readonly string[]; failure?: string }
	| { kind: "queued"; position: number }
	| { kind: "empty" | "cleared" | "no-owner" | "no-failure" };

interface GoalQueueHooks {
	isInputReady(): boolean;
	modeBlock(): string | undefined;
	prepareGoal(objective: string, autopilot: boolean): Promise<GoalModeState | void>;
	discardPreparedGoal(): Promise<void>;
	reportStartError(message: string, delivered: boolean): void;
}

/** Owns the waiting batch and hands off one objective after its predecessor has finished. */
export class InteractiveGoalQueue {
	#batch?: GoalBatch;
	#checkPending = false;

	constructor(
		private readonly session: AgentSession,
		private readonly hooks: GoalQueueHooks,
	) {}

	get isStarting(): boolean {
		return this.#current()?.phase === "starting";
	}

	get hasRunningOwner(): boolean {
		return this.#current()?.phase === "running";
	}

	command(objective: string): CommandResult | undefined {
		const batch = this.#current();
		switch (objective.trim()) {
			case "":
				return batch ? { kind: "list", items: batch.items, failure: batch.failure } : { kind: "empty" };
			case "clear":
				this.clear();
				return { kind: "cleared" };
			case "retry":
				if (batch?.phase !== "failed") return { kind: "no-failure" };
				batch.failure = undefined;
				batch.phase = "ready";
				this.schedule();
				return;
		}

		const goal = this.session.getGoalModeState()?.goal;
		if (!goal || goal.status === "complete" || goal.status === "dropped" || (batch && batch.phase !== "running")) {
			return { kind: "no-owner" };
		}
		const running = (this.#batch ??= {
			autopilot: goal.origin === "goal-autopilot",
			epoch: this.session.goalQueueEpoch,
			items: [],
			owner: goal.id,
			phase: "running",
			unsubscribe: this.session.subscribeGoalQueueChanges(() => this.schedule()),
		});
		return { kind: "queued", position: running.items.push(objective) };
	}

	clear(): void {
		this.#batch?.unsubscribe();
		this.#batch = undefined;
	}

	#current(): GoalBatch | undefined {
		if (this.#batch && this.#batch.epoch !== this.session.goalQueueEpoch) this.clear();
		return this.#batch;
	}

	goalChanged(state: GoalModeState | undefined): void {
		if (!state) return;
		// Admission records the new owner before the session publishes the new goal.
		const batch = this.#current();
		if (batch && (state.goal.status === "dropped" || batch.owner !== state.goal.id)) this.clear();
	}

	/** Release the queue only after goal mode has finished exiting. */
	goalExited(id: string): void {
		const batch = this.#current();
		if (batch?.phase !== "running" || batch.owner !== id) return;
		batch.phase = "ready";
		this.schedule();
	}

	schedule(): void {
		if (this.#current()?.phase !== "ready" || this.#checkPending) return;
		this.#checkPending = true;
		// Let completion settle before checking tools and yielding to any pending input.
		queueMicrotask(() => {
			this.#checkPending = false;
			const batch = this.#current();
			if (batch?.phase !== "ready" || !this.hooks.isInputReady() || !this.session.isIdleForInput()) return;
			// Speculation changes already wake the queue; ordinary input need not wait for them.
			if (this.session.compactionSpeculation === "running") return;
			void this.#start(batch);
		});
	}

	async #start(batch: GoalBatch): Promise<void> {
		batch.phase = "starting";
		const objective = batch.items[0]!;
		let goal: GoalModeState | undefined;
		let delivered = false;
		const current = () => !delivered && this.#current() === batch && batch.phase === "starting";
		let deferred = false;
		let blocked: string | undefined;
		const canDeliver = () => {
			if (!current()) return false;
			if (!this.hooks.isInputReady() || this.session.compactionSpeculation === "running") deferred = true;
			if (deferred) return false;
			blocked = this.hooks.modeBlock();
			return !blocked;
		};
		try {
			blocked = this.hooks.modeBlock();
			if (blocked) throw new Error(blocked);
			goal = (await this.hooks.prepareGoal(objective, batch.autopilot)) || undefined;
			if (!goal) throw new Error("Goal mode is unavailable in this session.");
			if (!canDeliver()) throw new AgentBusyError();
			await this.session.startQueuedGoal({ objective, goal }, canDeliver, owner => {
				delivered = true;
				if (this.#current() !== batch) return;
				batch.owner = owner;
				batch.items.shift();
				batch.phase = "running";
				if (!batch.items.length) this.clear();
			});
		} catch (error) {
			// Once delivered, an execution error belongs to the new goal, never to the queue.
			if (delivered) {
				if (this.session.goalQueueEpoch === batch.epoch) this.hooks.reportStartError(errorMessage(error), true);
				return;
			}
			if (!this.session.goalRuntime.canCreateGoal()) {
				// A different goal took over while our waiting objective was being prepared.
				if (current()) this.clear();
				return;
			}
			if (goal) await this.hooks.discardPreparedGoal();
			if (!current()) return;
			if (!blocked && (deferred || error instanceof AgentBusyError)) {
				batch.phase = "ready";
				this.schedule();
			} else {
				batch.failure = blocked ?? errorMessage(error);
				batch.phase = "failed";
				this.hooks.reportStartError(batch.failure, false);
			}
		}
	}
}
