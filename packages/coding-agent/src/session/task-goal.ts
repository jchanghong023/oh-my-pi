/**
 * Session-level goal supervision for the terminal `/task-goal` feature.
 *
 * The supervisor owns one branch goal, its phase and review sequence. It never
 * talks to a model itself: the host injects an acceptance `check`, a `send` for
 * user-role continuations, and the idle fact for the session. Every persisted
 * transition is a `task-goal` custom entry on the current branch, so `/branch`,
 * reopen and reset boundaries replay the same state.
 */
import type { SessionManager } from "./session-manager";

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
	/** Custom entry id of the `set` record; also the version every status entry references. */
	version: string;
	/** Goal text exactly as the user supplied it. */
	objective: string;
	phase: TaskGoalPhase;
	review?: TaskGoalReview;
}

export type TaskGoalVerdict = { kind: "pass" } | { kind: "authorization" } | { kind: "continue"; message: string };

/** Host text for an authorization-blocked goal; sent verbatim as a user message. */
export const TASK_GOAL_AUTHORIZATION = "本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。";

export const TASK_GOAL_CUSTOM_TYPE = "task-goal";

export interface TaskGoalSupervisorOptions {
	sessionManager: SessionManager;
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

interface SetRecord {
	kind: "set";
	objective: string;
}

interface StateRecord {
	kind: "state";
	version: string;
	phase: TaskGoalPhase;
	review?: TaskGoalReview;
}

interface ClearRecord {
	kind: "clear";
}

const PHASES: ReadonlySet<string> = new Set(["executing", "checking", "waiting", "pending", "paused", "complete"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parsePhase(value: unknown): TaskGoalPhase | undefined {
	return typeof value === "string" && PHASES.has(value) ? (value as TaskGoalPhase) : undefined;
}

function parseConfig(value: unknown): TaskGoalConfig | undefined {
	if (!isRecord(value)) return undefined;
	const { reviewCount, intervalSeconds, maxRetries } = value;
	if (typeof reviewCount !== "number" || typeof intervalSeconds !== "number" || typeof maxRetries !== "number") {
		return undefined;
	}
	return {
		reviewCount: Math.max(0, Math.floor(reviewCount)),
		intervalSeconds: Math.max(0, intervalSeconds),
		maxRetries: Math.max(0, Math.floor(maxRetries)),
	};
}

function parseReview(value: unknown): TaskGoalReview | undefined {
	if (!isRecord(value)) return undefined;
	const config = parseConfig(value.config);
	if (!config || typeof value.passed !== "number" || typeof value.retries !== "number") return undefined;
	const review: TaskGoalReview = {
		config,
		passed: Math.max(0, Math.floor(value.passed)),
		retries: Math.max(0, Math.floor(value.retries)),
	};
	if (typeof value.dueAt === "number" && Number.isFinite(value.dueAt)) review.dueAt = value.dueAt;
	return review;
}

function cloneReview(review: TaskGoalReview): TaskGoalReview {
	return { config: { ...review.config }, passed: review.passed, retries: review.retries, dueAt: review.dueAt };
}

function sameConfig(left: TaskGoalConfig, right: TaskGoalConfig): boolean {
	return (
		left.reviewCount === right.reviewCount &&
		left.intervalSeconds === right.intervalSeconds &&
		left.maxRetries === right.maxRetries
	);
}

function sameReview(left: TaskGoalReview | undefined, right: TaskGoalReview | undefined): boolean {
	if (!left || !right) return left === right;
	return (
		left.passed === right.passed &&
		left.retries === right.retries &&
		left.dueAt === right.dueAt &&
		sameConfig(left.config, right.config)
	);
}

function sameTaskGoalState(left: TaskGoalState | undefined, right: TaskGoalState | undefined): boolean {
	if (!left || !right) return left === right;
	return (
		left.version === right.version &&
		left.objective === right.objective &&
		left.phase === right.phase &&
		sameReview(left.review, right.review)
	);
}

function parseVerdict(value: TaskGoalVerdict | undefined): TaskGoalVerdict | undefined {
	if (!isRecord(value)) return undefined;
	if (value.kind === "pass") return { kind: "pass" };
	if (value.kind === "authorization") return { kind: "authorization" };
	if (value.kind === "continue" && typeof value.message === "string" && value.message.trim().length > 0) {
		return { kind: "continue", message: value.message };
	}
	return undefined;
}

export class TaskGoalSupervisor {
	readonly #sessionManager: SessionManager;
	readonly #isIdle: () => boolean;
	readonly #check: (state: TaskGoalState, signal: AbortSignal) => Promise<TaskGoalVerdict | undefined>;
	readonly #send: (text: string, isStillCurrent: () => boolean) => Promise<void>;
	readonly #getConfig: () => TaskGoalConfig;
	readonly #onChange: () => void;
	readonly #now: () => number;
	readonly #schedule: (callback: () => void, delayMs: number) => () => void;

	#state: TaskGoalState | undefined;
	/** Monotonic invalidation token; every persisted transition and cancellation advances it. */
	#generation = 0;
	#timerCancel: (() => void) | undefined;
	#request: { token: number; controller: AbortController } | undefined;
	/** A newer idle epoch arrived while a cancelled request was still settling. */
	#recheckAfterSettle = false;
	#primaryActive = false;
	#suspended = false;

	constructor(options: TaskGoalSupervisorOptions) {
		this.#sessionManager = options.sessionManager;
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

	/** Read the active branch and adopt its goal; an interrupted request restores as pending. */
	restore(): void {
		const replayed = this.#replay();
		this.#suspended = false;
		if (sameTaskGoalState(this.#state, replayed)) {
			// Repeated attach on the same branch: keep a live request and its timers.
			this.#onChange();
			if (replayed?.phase === "waiting" && replayed.review?.dueAt !== undefined) {
				this.#ensureTimer(replayed.review.dueAt);
			}
			return;
		}
		this.#invalidate();
		let next = replayed;
		if (next?.phase === "checking") {
			const local = this.#state;
			if (local && local.version === next.version && local.phase === "pending" && !local.review) {
				// Our own detach cancelled the request: the phase was already derived
				// in memory, so focusing the terminal again writes nothing.
				next = local;
				this.#state = next;
				this.#onChange();
			} else {
				next = { ...next, phase: "pending", review: undefined };
				this.#state = next;
				this.#commitState();
			}
		} else if (next?.phase === "waiting" && next.review?.dueAt === undefined) {
			next = { ...next, phase: "pending", review: undefined };
			this.#state = next;
			this.#commitState();
		} else if (next?.phase === "executing" && !this.#primaryActive && this.#isIdle()) {
			// A persisted "executing" phase belongs to a round interrupted by close,
			// reset or an unplanned reopen. There is no live round now, so the goal
			// waits for a genuinely new run instead of looking in-flight.
			next = { ...next, phase: "pending", review: undefined };
			this.#state = next;
			this.#commitState();
		} else {
			this.#state = next;
			this.#onChange();
		}
		if (next?.phase === "waiting" && next.review?.dueAt !== undefined && !this.#primaryActive) {
			this.#ensureTimer(next.review.dueAt);
		}
	}

	/** Stop all work on focus loss without persisting a phase it did not earn. */
	detach(): void {
		this.#suspended = true;
		this.#primaryActive = false;
		this.#invalidate();
		const state = this.#state;
		if (state?.phase === "checking") {
			// The cancelled request can no longer produce a verdict for this goal;
			// keep the fact for a same-process reattach without appending an entry.
			this.#state = { ...state, phase: "pending", review: undefined };
		}
	}

	/** Persist a new goal version and invalidate everything the previous version owned. */
	set(objective: string): string {
		this.#invalidate();
		// An explicit user command in this session's own view re-enables work even
		// if the view was suspended after a focus change.
		this.#suspended = false;
		const version = this.#sessionManager.appendCustomEntry(TASK_GOAL_CUSTOM_TYPE, {
			kind: "set",
			objective,
		} satisfies SetRecord);
		this.#state = { version, objective, phase: "executing" };
		this.#commitState();
		return version;
	}

	clear(): void {
		this.#invalidate();
		this.#sessionManager.appendCustomEntry(TASK_GOAL_CUSTOM_TYPE, { kind: "clear" } satisfies ClearRecord);
		this.#state = undefined;
		this.#onChange();
	}

	/** A new primary run started: old verdicts, timers and sends are stale. */
	onPrimaryStart(): void {
		this.#primaryActive = true;
		this.#invalidate();
		const state = this.#state;
		if (!state || state.phase === "complete" || state.phase === "paused") return;
		if (state.phase !== "executing" || state.review) {
			this.#state = { ...state, phase: "executing", review: undefined };
			this.#commitState();
		}
	}

	/** A complete run ended idle: the one place a new acceptance round begins. */
	onPrimaryEnd(): void {
		this.#primaryActive = false;
		if (!this.#state || this.#state.phase === "complete" || this.#state.phase === "paused") return;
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
	 * finished). Only a review that already has a saved deadline is resumed; this
	 * deliberately never starts a fresh initial acceptance after a reopen, a
	 * `set` without a finished run, or a pending goal.
	 */
	onIdle(): void {
		const state = this.#state;
		if (!state || state.phase !== "waiting" || state.review?.dueAt === undefined) return;
		if (this.#suspended || this.#primaryActive || !this.#isIdle()) return;
		if (this.#request) {
			this.#recheckAfterSettle = true;
			return;
		}
		if (state.review.dueAt > this.#now()) {
			this.#ensureTimer(state.review.dueAt);
			return;
		}
		this.#startCheck();
	}

	/** Another sender entered the queue: cancel work, but never lift a manual pause. */
	onExternalSubmission(): void {
		const state = this.#state;
		if (!state) return;
		this.#invalidate();
		if (state.phase === "complete" || state.phase === "paused") return;
		if (state.phase !== "executing" || state.review) {
			this.#state = { ...state, phase: "executing", review: undefined };
			this.#commitState();
		}
	}

	/** Genuine user input was delivered: the only event that lifts a manual pause. */
	onUserMessage(): void {
		const state = this.#state;
		if (!state || state.phase === "complete") return;
		this.#invalidate();
		if (state.phase === "executing" && !state.review) return;
		this.#state = { ...state, phase: "executing", review: undefined };
		this.#commitState();
	}

	/** Manual stop: preserve the goal and block automatic work until delivered user input. */
	pause(): boolean {
		const state = this.#state;
		if (!state || state.phase === "complete" || state.phase === "paused") return false;
		this.#invalidate();
		this.#state = { ...state, phase: "paused", review: undefined };
		this.#commitState();
		return true;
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

	#commitState(): void {
		const state = this.#state;
		if (!state) return;
		const record: StateRecord = {
			kind: "state",
			version: state.version,
			phase: state.phase,
		};
		if (state.review) record.review = cloneReview(state.review);
		this.#sessionManager.appendCustomEntry(TASK_GOAL_CUSTOM_TYPE, record);
		this.#onChange();
	}

	#replay(): TaskGoalState | undefined {
		let objective: string | undefined;
		let version: string | undefined;
		let state: TaskGoalState | undefined;
		for (const entry of this.#sessionManager.getBranch()) {
			if (entry.type === "reset_boundary") {
				objective = undefined;
				version = undefined;
				state = undefined;
				continue;
			}
			if (entry.type !== "custom" || entry.customType !== TASK_GOAL_CUSTOM_TYPE) continue;
			const data = entry.data;
			if (!isRecord(data)) continue;
			const kind = data.kind;
			if (kind === "set") {
				if (typeof data.objective !== "string") continue;
				objective = data.objective;
				version = entry.id;
				state = undefined;
				continue;
			}
			if (kind === "clear") {
				objective = undefined;
				version = undefined;
				state = undefined;
				continue;
			}
			if (kind !== "state" || !version || data.version !== version) continue;
			const phase = parsePhase(data.phase);
			if (!phase) continue;
			const review = parseReview(data.review);
			state = review
				? { version, objective: objective ?? "", phase, review }
				: { version, objective: objective ?? "", phase };
		}
		return state;
	}

	/** Start acceptance or resume the saved review deadline for a now-idle run. */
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
		if (!this.#isIdle() || this.#primaryActive) return;
		this.#startCheck();
	}

	#ensureTimer(dueAt: number): void {
		if (this.#timerCancel || this.#primaryActive || this.#suspended || !this.#isIdle()) return;
		const state = this.#state;
		if (!state || state.phase !== "waiting" || state.review?.dueAt !== dueAt) return;
		const token = this.#generation;
		this.#timerCancel = this.#schedule(
			() => {
				this.#onTimer(token);
			},
			Math.max(0, dueAt - this.#now()),
		);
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
		const token = ++this.#generation;
		const controller = new AbortController();
		const request = { token, controller };
		const checkingState: TaskGoalState = { ...state, phase: "checking" };
		this.#request = request;
		this.#cancelTimer();
		this.#state = checkingState;
		this.#commitState();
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
			// arm a review or mark completion on stale evidence, and no later idle
			// tick is guaranteed to release a lingering "checking" phase. Park the
			// goal for the next genuine round instead; nothing is sent or armed.
			this.#state = { ...state, phase: "pending", review: undefined };
			this.#commitState();
			return;
		}
		const parsed = parseVerdict(verdict);
		if (!parsed) {
			this.#recordFailure(state);
			return;
		}
		if (parsed.kind === "pass") {
			this.#recordPass(state, token);
			return;
		}
		const text = parsed.kind === "authorization" ? TASK_GOAL_AUTHORIZATION : parsed.message;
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
		this.#state = { ...current, phase: "pending", review: undefined };
		this.#commitState();
	}

	#recordFailure(state: TaskGoalState): void {
		const review = state.review;
		if (review && review.retries < review.config.maxRetries) {
			const dueAt = this.#now() + review.config.intervalSeconds * 1000;
			this.#state = {
				...state,
				phase: "waiting",
				review: { ...review, retries: review.retries + 1, dueAt },
			};
			this.#commitState();
			this.#ensureTimer(dueAt);
			return;
		}
		this.#state = { ...state, phase: "pending", review: undefined };
		this.#commitState();
	}

	#recordPass(state: TaskGoalState, token: number): void {
		if (!this.#isCurrent(token)) return;
		const existing = state.review;
		if (!existing) {
			const config = parseConfig(this.#getConfig()) ?? { reviewCount: 0, intervalSeconds: 0, maxRetries: 0 };
			if (config.reviewCount <= 0) {
				this.#state = { ...state, phase: "complete", review: { config, passed: 0, retries: 0 } };
				this.#commitState();
				return;
			}
			const dueAt = this.#now() + config.intervalSeconds * 1000;
			this.#state = { ...state, phase: "waiting", review: { config, passed: 0, dueAt, retries: 0 } };
			this.#commitState();
			this.#ensureTimer(dueAt);
			return;
		}
		const passed = existing.passed + 1;
		if (passed >= existing.config.reviewCount) {
			this.#state = {
				...state,
				phase: "complete",
				review: { config: existing.config, passed, retries: 0 },
			};
			this.#commitState();
			return;
		}
		const dueAt = this.#now() + existing.config.intervalSeconds * 1000;
		this.#state = {
			...state,
			phase: "waiting",
			review: { ...existing, passed, retries: 0, dueAt },
		};
		this.#commitState();
		this.#ensureTimer(dueAt);
	}
}
