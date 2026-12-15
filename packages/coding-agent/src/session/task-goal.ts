/**
 * Session-level goal supervision for the terminal `/task-goal` feature.
 *
 * The supervisor owns the live session's goal and phase in memory. The host
 * supplies the independent acceptance check and delivery of user-role
 * continuations. One check runs per completed round: a valid pass completes
 * the goal immediately, and every other outcome leaves it pending without an
 * automatic retry.
 */

import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import unattendedBlock from "../prompts/goals/goal-autopilot-unattended.md" with { type: "text" };

export type TaskGoalPhase = "executing" | "checking" | "pending" | "paused" | "complete";

export interface TaskGoalState {
	/** Supervisor-local identity for this setting of the goal. */
	version: string;
	/** Goal text exactly as the user supplied it. */
	objective: string;
	phase: TaskGoalPhase;
}

export type TaskGoalVerdict = { kind: "pass" } | { kind: "authorization" } | { kind: "continue"; message: string };

/** Host text for an authorization-blocked goal; sent verbatim as a user message. */
export const TASK_GOAL_AUTHORIZATION = "本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。";

export interface TaskGoalSupervisorOptions {
	/** Whether the whole session run has ended (not merely a model loop stop). */
	isIdle: () => boolean;
	/** Runs the independent acceptance request; undefined means no usable verdict. */
	check: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>;
	/** Delivers a user-role continuation; must call `isStillCurrent` at the real commit point. */
	send: (text: string, isStillCurrent: () => boolean) => Promise<void>;
	/** UI notification for a visible state change. */
	onChange: () => void;
}

export class TaskGoalSupervisor {
	readonly #isIdle: () => boolean;
	readonly #check: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>;
	readonly #send: (text: string, isStillCurrent: () => boolean) => Promise<void>;
	readonly #onChange: () => void;

	#state: TaskGoalState | undefined;
	#goalVersion = 0;
	/** Monotonic token for requests and asynchronous verdicts. */
	#generation = 0;
	#request: { token: number; controller: AbortController } | undefined;
	/** A newer idle epoch arrived while a cancelled request was still settling. */
	#idleAfterSettle = false;
	/** An acceptance round was deferred (detach-cancelled, busy-discarded, or ended while detached). */
	#deferredAcceptance = false;
	#primaryActive = false;
	#suspended = false;

	constructor(options: TaskGoalSupervisorOptions) {
		this.#isIdle = options.isIdle;
		this.#check = options.check;
		this.#send = options.send;
		this.#onChange = options.onChange;
	}

	get state(): TaskGoalState | undefined {
		return this.#state;
	}

	/** Resume a deferred acceptance when the main view takes ownership again. */
	attach(): void {
		if (!this.#suspended) return;
		this.#suspended = false;
		const state = this.#state;
		if (!state) return;
		this.#onChange();
		// Only a run that ended while detached is caught up here; a
		// detach-cancelled check stays pending until the host reports idle.
		if (this.#deferredAcceptance && state.phase === "executing") this.#onIdleEpoch();
	}

	/** Stop automatic work on focus loss, keeping the goal in memory. */
	detach(): void {
		this.#suspended = true;
		this.#primaryActive = false;
		this.#invalidate();
		const state = this.#state;
		if (state?.phase === "checking") {
			// A cancelled check is not a verdict: leave it pending until the
			// returning view reports idle, without sending or completing.
			this.#deferredAcceptance = true;
			this.#setState({ ...state, phase: "pending" });
		}
	}

	/** Reserve a version for an objective whose first message has not been admitted. */
	prepareGoal(objective: string): TaskGoalState {
		return { version: String(++this.#goalVersion), objective, phase: "executing" };
	}

	/** Publish the new goal when the host takes ownership of its first message. */
	activateGoal(state: TaskGoalState): void {
		this.#invalidate();
		this.#deferredAcceptance = false;
		this.#suspended = false;
		this.#setState(state);
	}

	/** Set a new goal version and invalidate everything the previous version owned. */
	set(objective: string): string {
		const state = this.prepareGoal(objective);
		this.activateGoal(state);
		return state.version;
	}

	clear(): void {
		this.#invalidate();
		this.#deferredAcceptance = false;
		this.#setState(undefined);
	}

	/** A new primary run started: old verdicts and sends are stale. */
	onPrimaryStart(): void {
		this.#invalidateGoal({ liftPause: false, enterPending: false, primaryActive: true });
	}

	/** A complete run ended idle: the one place a new acceptance round begins. */
	onPrimaryEnd(): void {
		this.#primaryActive = false;
		if (!this.#state || this.#state.phase === "complete" || this.#state.phase === "paused") return;
		if (this.#suspended) {
			// The run ended while detached: defer one fresh acceptance to reattach.
			this.#deferredAcceptance = true;
			return;
		}
		if (this.#request) {
			// A cancelled acceptance still settling: resume this idle epoch once it exits.
			this.#invalidate();
			this.#idleAfterSettle = true;
			return;
		}
		this.#onIdleEpoch();
	}

	/**
	 * The host became idle outside a primary end (for example on reattach).
	 * Only a deferred acceptance resumes here; an executing goal still waits
	 * for its own round to end.
	 */
	onIdle(): void {
		if (this.#deferredAcceptance) this.#onIdleEpoch();
	}

	/** Genuine user input was delivered: the only event that lifts a manual pause. */
	onUserMessage(): void {
		this.#invalidateGoal({ liftPause: true, enterPending: false });
	}

	/**
	 * A rewind abort stopped the live round before its branch transition was
	 * chosen. Its evidence can no longer be accepted: drop an in-flight check
	 * and leave the retained goal waiting for a genuinely new round, without
	 * treating the abort as a manual pause or opening an acceptance round.
	 * Paused and completed goals keep their terminal phases.
	 */
	onRewindAbort(): void {
		// The aborted loop will not deliver its normal primary-end notification.
		this.#invalidateGoal({ liftPause: false, enterPending: true, primaryActive: false });
	}

	/** Manual stop: preserve the goal and block automatic work until delivered user input. */
	pause(): boolean {
		const state = this.#state;
		if (!state || state.phase === "complete" || state.phase === "paused") return false;
		this.#deferredAcceptance = false;
		this.#invalidate();
		this.#setState({ ...state, phase: "paused" });
		return true;
	}

	/**
	 * The one invalidation entry behind primary-start, delivered user-message and rewind-abort handling.
	 * `liftPause` is only for genuine
	 * user input; `enterPending` (rewind) parks an executing or checking goal at
	 * pending and leaves terminal phases untouched. A fresh round supersedes any
	 * deferred acceptance.
	 */
	#invalidateGoal(options: { liftPause: boolean; enterPending: boolean; primaryActive?: boolean }): void {
		if (options.primaryActive !== undefined) this.#primaryActive = options.primaryActive;
		const state = this.#state;
		if (!state) return;
		if (options.enterPending && state.phase !== "executing" && state.phase !== "checking") return;
		if (state.phase === "complete" && options.liftPause) return;
		this.#invalidate();
		this.#deferredAcceptance = false;
		if (state.phase === "complete" || (state.phase === "paused" && !options.liftPause)) return;
		if (options.enterPending) {
			this.#setState({ ...state, phase: "pending" });
			return;
		}
		if (state.phase === "executing") return;
		this.#setState({ ...state, phase: "executing" });
	}

	/** Bump the token and abort any in-flight acceptance. */
	#invalidate(): void {
		this.#generation++;
		this.#idleAfterSettle = false;
		this.#request?.controller.abort();
	}

	#isCurrent(token: number): boolean {
		return this.#generation === token;
	}

	#setState(state: TaskGoalState | undefined): void {
		this.#state = state;
		this.#onChange();
	}

	/** Start the one acceptance round for a now-idle, not-yet-settled goal. */
	#onIdleEpoch(): void {
		const state = this.#state;
		if (!state || state.phase === "complete" || state.phase === "paused") return;
		if (this.#suspended) return;
		if (this.#request) {
			this.#idleAfterSettle = true;
			return;
		}
		if (!this.#isIdle() || this.#primaryActive) {
			this.#deferredAcceptance = true;
			return;
		}
		this.#startCheck();
	}

	#startCheck(): void {
		const state = this.#state;
		if (!state) return;
		if (this.#request || this.#primaryActive || !this.#isIdle() || this.#suspended) return;
		this.#deferredAcceptance = false;
		const token = ++this.#generation;
		const controller = new AbortController();
		const request = { token, controller };
		const checkingState: TaskGoalState = { ...state, phase: "checking" };
		this.#request = request;
		this.#setState(checkingState);
		void this.#runCheck(request, checkingState);
	}

	async #runCheck(request: { token: number; controller: AbortController }, state: TaskGoalState): Promise<void> {
		let verdict: TaskGoalVerdict | undefined;
		try {
			verdict = await this.#check(state, request.controller.signal);
		} catch {
			verdict = undefined;
		}
		if (this.#request === request) this.#request = undefined;
		if (this.#isCurrent(request.token)) {
			await this.#applyVerdict(verdict, request.token);
		}
		if (this.#idleAfterSettle) {
			this.#idleAfterSettle = false;
			this.#onIdleEpoch();
		}
	}

	async #applyVerdict(verdict: TaskGoalVerdict | undefined, token: number): Promise<void> {
		const state = this.#state;
		if (!state || !this.#isCurrent(token) || state.phase !== "checking") return;
		if (this.#suspended || this.#primaryActive || !this.#isIdle()) {
			// The host is busy with a run, maintenance or a transition that had no
			// agent_start to invalidate this request. Applying the verdict now would
			// mark completion on stale evidence. Discard it and recheck at idle;
			// nothing is sent and no verdict is reused.
			this.#deferredAcceptance = true;
			this.#setState({ ...state, phase: "pending" });
			return;
		}
		if (!verdict || verdict.kind === "pass") {
			// Invalid, unavailable or passing: a pass completes now; everything
			// else stays pending with no automatic retry.
			this.#setState({ ...state, phase: verdict ? "complete" : "pending" });
			return;
		}
		const text =
			verdict.kind === "authorization" ? TASK_GOAL_AUTHORIZATION : verdict.message + "\n\n" + unattendedBlock;
		let busyRejected = false;
		try {
			await this.#send(text, () => {
				const current = this.#state;
				return (
					this.#isCurrent(token) &&
					current !== undefined &&
					current.phase !== "paused" &&
					current.phase !== "complete" &&
					this.#isIdle() &&
					!this.#primaryActive
				);
			});
		} catch (error) {
			// Only a typed busy rejection means the host refused to start the
			// continuation; other failures leave the goal pending without retries.
			busyRejected = error instanceof AgentBusyError;
		}
		if (!this.#isCurrent(token)) return;
		const current = this.#state;
		if (!current || current.phase === "paused" || current.phase === "complete") return;
		this.#setState({ ...current, phase: "pending" });
		if (busyRejected) this.#onIdleEpoch();
	}
}
