/**
 * Session-level goal supervision for the terminal `/task-goal` feature.
 *
 * The supervisor owns the live session's goal, phase and review sequence in
 * memory. The host supplies the independent acceptance check, delivery of
 * user-role continuations, and the idle fact for the session.
 */

import unattendedBlock from "../prompts/goals/goal-autopilot-unattended.md" with { type: "text" };

export interface TaskGoalConfig {
	/** Additional passes required after the first acceptance (0 completes immediately). */
	reviewCount: number;
	/** Delay between review checks, in seconds. */
	intervalSeconds: number;
	/** Failed-review retries allowed within one review round. */
	maxRetries: number;
}

export type TaskGoalPhase = "executing" | "checking" | "waiting" | "pending" | "paused" | "complete";

export interface TaskGoalReview {
	/** Settings snapshot taken by the first pass of this review sequence. */
	config: TaskGoalConfig;
	/** Additional passes already counted (the initial pass is not included). */
	passed: number;
	/** Epoch milliseconds of the next scheduled review; absent for a terminal sequence. */
	dueAt?: number;
	/** Failed attempts spent in the current review round. */
	retries: number;
}

export interface TaskGoalState {
	/** Supervisor-local identity for this setting of the goal. */
	version: string;
	/** Goal text exactly as the user supplied it. */
	objective: string;
	phase: TaskGoalPhase;
	review?: TaskGoalReview;
}

export type TaskGoalVerdict = { kind: "pass" } | { kind: "authorization" } | { kind: "continue"; message: string };

/** Host text for an authorization-blocked goal; sent verbatim as a user message. */
export const TASK_GOAL_AUTHORIZATION = "本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。";

/** Polls the idle fact while a due review waits behind a busy host. */
const BUSY_RETRY_DELAY_MS = 1_000;

export interface TaskGoalSupervisorOptions {
	/** Whether the whole session run has ended (not merely a model loop stop). */
	isIdle: () => boolean;
	/** Runs the independent acceptance request; undefined means no usable verdict. */
	check: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>;
	/** Delivers a user-role continuation; must call `isStillCurrent` at the real commit point. */
	send: (text: string, isStillCurrent: () => boolean) => Promise<void>;
	/** Reads the current settings; only consulted when a review sequence starts. */
	getConfig: () => TaskGoalConfig;
	/** UI notification for a visible state change. */
	onChange: () => void;
	now?: () => number;
	schedule?: (callback: () => void, delayMs: number) => () => void;
}

export class TaskGoalSupervisor {
	readonly #isIdle: () => boolean;
	readonly #check: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>;
	readonly #send: (text: string, isStillCurrent: () => boolean) => Promise<void>;
	readonly #getConfig: () => TaskGoalConfig;
	readonly #onChange: () => void;
	readonly #now: () => number;
	readonly #schedule: (callback: () => void, delayMs: number) => () => void;

	#state: TaskGoalState | undefined;
	/** Monotonic token for goal versions and async work invalidation. */
	#generation = 0;
	#timerCancel: (() => void) | undefined;
	#request: { token: number; controller: AbortController } | undefined;
	/** A newer idle epoch arrived while a cancelled request was still settling. */
	#recheckAfterSettle = false;
	/** One acceptance round was deferred (detach-cancelled, busy-discarded, or ended while detached). */
	#deferredAcceptance = false;
	#primaryActive = false;
	#suspended = false;

	constructor(options: TaskGoalSupervisorOptions) {
		this.#isIdle = options.isIdle;
		this.#check = options.check;
		this.#send = options.send;
		this.#getConfig = options.getConfig;
		this.#onChange = options.onChange;
		this.#now = options.now ?? Date.now;
		this.#schedule =
			options.schedule ??
			((callback, delayMs) => {
				const timer = setTimeout(callback, delayMs);
				timer.unref?.();
				return () => clearTimeout(timer);
			});
	}

	get state(): TaskGoalState | undefined {
		return this.#state;
	}

	/**
	 * Resume a retained review deadline. A deferred acceptance (one cancelled
	 * by detach, discarded while busy, or ended while detached) runs exactly
	 * one fresh check here when the host is already idle and no waiting
	 * deadline is retained.
	 */
	attach(): void {
		if (!this.#suspended) return;
		this.#suspended = false;
		const state = this.#state;
		if (!state) return;
		this.#onChange();
		if (state.phase === "waiting" && state.review?.dueAt !== undefined) {
			this.#ensureTimer(state.review.dueAt);
			return;
		}
		// Only a run that ended while detached (still executing, never checked)
		// is caught up here; a detach-cancelled check stays pending until the
		// host next reports idle.
		if (this.#deferredAcceptance && state.phase === "executing") this.#onIdleEpoch();
	}

	/** Stop automatic work on focus loss, keeping the goal in memory. */
	detach(): void {
		this.#suspended = true;
		this.#primaryActive = false;
		this.#invalidate();
		const state = this.#state;
		if (state?.phase === "checking") {
			// A cancelled check stays pending; the deferred marker lets one
			// fresh check run on reattach instead of replaying this verdict.
			this.#deferredAcceptance = true;
			this.#state = { ...state, phase: "pending", review: undefined };
		}
	}

	/** Set a new goal version and invalidate everything the previous version owned. */
	set(objective: string): string {
		this.#invalidate();
		this.#deferredAcceptance = false;
		// An explicit user command in this session's own view re-enables work even
		// if the view was suspended after a focus change.
		this.#suspended = false;
		const version = String(this.#generation);
		this.#setState({ version, objective, phase: "executing" });
		return version;
	}

	clear(): void {
		this.#invalidate();
		this.#deferredAcceptance = false;
		this.#setState(undefined);
	}

	/** A new primary run started: old verdicts, timers and sends are stale. */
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
			// A cancelled acceptance still settling: retry this idle epoch once it exits.
			this.#invalidate();
			this.#recheckAfterSettle = true;
			return;
		}
		this.#onIdleEpoch();
	}

	/**
	 * The host became idle outside a primary end (for example a manual compaction
	 * finished). Only a review with an existing deadline can resume here,
	 * never a fresh initial acceptance.
	 */
	onIdle(): void {
		if (this.#deferredAcceptance) {
			this.#onIdleEpoch();
			return;
		}
		const state = this.#state;
		if (!state || state.phase !== "waiting" || state.review?.dueAt === undefined) return;
		if (this.#suspended || this.#primaryActive) return;
		if (this.#request) {
			this.#recheckAfterSettle = true;
			return;
		}
		// Busy: #ensureTimer keeps the due review behind a retry timer instead
		// of dropping it; the check itself still only starts at idle.
		if (!this.#isIdle() || state.review.dueAt > this.#now()) {
			this.#ensureTimer(state.review.dueAt);
			return;
		}
		this.#startCheck();
	}

	/** Another sender entered the queue: cancel work, but never lift a manual pause. */
	onExternalSubmission(): void {
		this.#invalidateGoal({ liftPause: false, enterPending: false });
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
		this.#setState({ ...state, phase: "paused", review: undefined });
		return true;
	}

	/**
	 * The one invalidation entry behind primary-start, external-submission,
	 * user-message and rewind-abort handling. `liftPause` is only for genuine
	 * user input; `enterPending` (rewind) parks an executing/checking goal at
	 * pending and leaves other phases — including a waiting deadline —
	 * untouched. A fresh round supersedes any deferred acceptance.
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
			this.#setState({ ...state, phase: "pending", review: undefined });
			return;
		}
		if (state.phase === "executing" && !state.review) return;
		this.#setState({ ...state, phase: "executing", review: undefined });
	}

	/** Bump the token, cancel the review timer, then abort any in-flight acceptance. */
	#invalidate(): void {
		this.#generation++;
		this.#recheckAfterSettle = false;
		this.#cancelTimer();
		this.#request?.controller.abort();
	}

	#cancelTimer(): void {
		if (!this.#timerCancel) return;
		const cancel = this.#timerCancel;
		this.#timerCancel = undefined;
		cancel();
	}

	#isCurrent(token: number): boolean {
		return this.#generation === token;
	}

	#setState(state: TaskGoalState | undefined): void {
		this.#state = state;
		this.#onChange();
	}

	/** Start acceptance or resume the retained review deadline for a now-idle run. */
	#onIdleEpoch(): void {
		const state = this.#state;
		if (!state || state.phase === "complete" || state.phase === "paused") return;
		if (this.#suspended) return;
		if (state.phase === "waiting" && state.review?.dueAt !== undefined) {
			const remaining = state.review.dueAt - this.#now();
			if (remaining > 0) {
				this.#ensureTimer(state.review.dueAt);
				return;
			}
		}
		if (this.#request) {
			this.#recheckAfterSettle = true;
			return;
		}
		if (!this.#isIdle() || this.#primaryActive) {
			// A due waiting review must survive a busy host: #ensureTimer arms a
			// retry instead of dropping the deadline, so this supervisor resumes
			// it at the next idle poll even without another host notification.
			if (state.phase === "waiting" && state.review?.dueAt !== undefined) {
				this.#ensureTimer(state.review.dueAt);
			}
			this.#deferredAcceptance = true;
			return;
		}
		this.#startCheck();
	}

	#ensureTimer(dueAt: number): void {
		if (this.#timerCancel || this.#primaryActive || this.#suspended) return;
		const state = this.#state;
		if (!state || state.phase !== "waiting" || state.review?.dueAt !== dueAt) return;
		const token = this.#generation;
		// While busy, arm a short retry instead of dropping the deadline: the
		// callback re-enters #onTimer, which re-arms until idle and the deadline
		// is due, then starts exactly one check. One timer slot, never stacked.
		const delayMs = this.#isIdle() ? Math.max(0, dueAt - this.#now()) : BUSY_RETRY_DELAY_MS;
		this.#timerCancel = this.#schedule(() => {
			this.#onTimer(token);
		}, delayMs);
	}

	#onTimer(token: number): void {
		if (token !== this.#generation) return;
		this.#timerCancel = undefined;
		const state = this.#state;
		if (!state || state.phase !== "waiting" || state.review?.dueAt === undefined) return;
		const remaining = state.review.dueAt - this.#now();
		if (remaining > 0) {
			this.#ensureTimer(state.review.dueAt);
			return;
		}
		if (this.#request) {
			this.#recheckAfterSettle = true;
			return;
		}
		this.#onIdleEpoch();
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
		this.#cancelTimer();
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
		if (this.#recheckAfterSettle) {
			this.#recheckAfterSettle = false;
			this.#onIdleEpoch();
		}
	}

	async #applyVerdict(verdict: TaskGoalVerdict | undefined, token: number): Promise<void> {
		const state = this.#state;
		if (!state || !this.#isCurrent(token) || state.phase !== "checking") return;
		if (this.#suspended || this.#primaryActive || !this.#isIdle()) {
			// The host is busy with a run, maintenance or a transition that had no
			// agent_start to invalidate this request. Applying the verdict now would
			// arm a review or mark completion on stale evidence. Discard it, but
			// keep a review snapshot parked as a due waiting review so the next
			// idle epoch rechecks the same round instead of losing its count; an
			// initial check has no snapshot yet and stays pending for a fresh
			// round. Nothing is sent; #ensureTimer only retries while busy.
			this.#deferredAcceptance = true;
			const review = state.review;
			if (review) {
				const dueAt = review.dueAt ?? this.#now();
				this.#setState({ ...state, phase: "waiting", review: { ...review, dueAt } });
				this.#ensureTimer(dueAt);
			} else {
				this.#setState({ ...state, phase: "pending", review: undefined });
			}
			return;
		}
		// The review layer already validated the verdict shape; trust the type here.
		const parsed = verdict;
		if (!parsed) {
			this.#recordFailure(state);
			return;
		}
		if (parsed.kind === "pass") {
			this.#recordPass(state, token);
			return;
		}
		const text =
			parsed.kind === "authorization" ? TASK_GOAL_AUTHORIZATION : parsed.message + "\n\n" + unattendedBlock;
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
		} catch {
			// A failed send leaves the goal pending; it must never mark completion.
		}
		if (!this.#isCurrent(token)) return;
		const current = this.#state;
		if (!current || current.phase === "paused" || current.phase === "complete") return;
		this.#setState({ ...current, phase: "pending", review: undefined });
	}

	#recordFailure(state: TaskGoalState): void {
		const review = state.review;
		if (review && review.retries < review.config.maxRetries) {
			const dueAt = this.#now() + review.config.intervalSeconds * 1000;
			this.#setState({
				...state,
				phase: "waiting",
				review: { ...review, retries: review.retries + 1, dueAt },
			});
			this.#ensureTimer(dueAt);
			return;
		}
		this.#setState({ ...state, phase: "pending", review: undefined });
	}

	#recordPass(state: TaskGoalState, token: number): void {
		if (!this.#isCurrent(token)) return;
		const existing = state.review;
		if (!existing) {
			const config = { ...this.#getConfig() };
			if (config.reviewCount <= 0) {
				this.#setState({ ...state, phase: "complete", review: { config, passed: 0, retries: 0 } });
				return;
			}
			const dueAt = this.#now() + config.intervalSeconds * 1000;
			this.#setState({ ...state, phase: "waiting", review: { config, passed: 0, dueAt, retries: 0 } });
			this.#ensureTimer(dueAt);
			return;
		}
		const passed = existing.passed + 1;
		if (passed >= existing.config.reviewCount) {
			this.#setState({
				...state,
				phase: "complete",
				review: { config: existing.config, passed, retries: 0 },
			});
			return;
		}
		const dueAt = this.#now() + existing.config.intervalSeconds * 1000;
		this.#setState({
			...state,
			phase: "waiting",
			review: { ...existing, passed, retries: 0, dueAt },
		});
		this.#ensureTimer(dueAt);
	}
}
