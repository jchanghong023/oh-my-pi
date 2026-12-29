/**
 * A subagent run that holds one spawn-semaphore permit until it settles.
 *
 * The task tool starts every spawn through a `SpawnRun`: during dispatch, or
 * speculatively while the call's `tasks[]` still streams (see
 * `./speculative-launch`). The run executes detached from any owner; the
 * owner that adopts it binds its abort signal and progress/artifact sinks via
 * {@link SpawnRun.attach}, and the latest progress update replays on attach so
 * a run that advanced before adoption is not rendered as pending.
 *
 * A detached (job-backed) run's body also waits on {@link SpawnRun.admit}: the
 * permit bounds concurrency, while admission (the root's background-job cap)
 * decides whether the run may reach its executor at all.
 */
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { AsyncJobRunContext } from "../async/job-manager";
import type { TaskToolDetails } from "./task-details";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { TOOLS_SOURCE_LABEL } from "./widget-inputs";

/** Wall-clock stamps a spawn reports to the executor: call time and permit time. */
export interface SpawnLaunchTiming {
	invokedAt: number;
	acquiredAt: number;
}

/** Permit source bounding concurrent subagents; the task tool's session semaphore. */
export interface SpawnPermit {
	acquire(signal: AbortSignal): Promise<void>;
	admit(signal: AbortSignal, markRunning: AsyncJobRunContext["markRunning"]): void | Promise<void>;
	release(): void;
}

/** Everything the run body needs from its `SpawnRun`. */
export interface SpawnRunBody {
	signal: AbortSignal;
	timing: SpawnLaunchTiming;
	onUpdate: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained: (cleanup: () => Promise<void>) => void;
	/** The run's {@link SpawnRun.tools} tap. */
	tools: TextTap;
}

/** Launch-time identity an adopter checks: the pre-claimed agent id and whether the run is job-detached. */
export interface SpawnIdentity {
	agentId?: string;
	detached: boolean;
}

/** Owner bindings applied when a run is adopted. */
export interface SpawnRunOwner {
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained?: (cleanup: () => Promise<void>) => void;
}

export class SpawnRun {
	readonly #controller = new AbortController();
	readonly #permit: SpawnPermit;
	#onUpdate: AgentToolUpdateCallback<TaskToolDetails> | undefined;
	#lastUpdate: AgentToolResult<TaskToolDetails> | undefined;
	#onArtifactsRetained: ((cleanup: () => Promise<void>) => void) | undefined;
	#retainedCleanup: (() => Promise<void>) | undefined;
	#discarded = false;
	readonly #retire: (() => Promise<void>) | undefined;
	/**
	 * Admission gate of a detached run: its body waits here until the owning
	 * job admits it, and {@link SpawnRun.admit} settles it, so a refused
	 * background-job admission never reaches the executor. Unused by inline
	 * runs, which no job owns.
	 */
	readonly #admission = Promise.withResolvers<void>();
	#admissionSettled = false;
	#onAdmissionAbort: (() => void) | undefined;
	#jobSettled: Promise<void> | undefined;
	/**
	 * The subagent's finished tool calls with their results, as the `tools`
	 * source of its job widget; closed once the run settles.
	 */
	readonly tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
	/** Resolves once the permit is held; rejects with the acquire error when aborted first. */
	readonly started: Promise<SpawnLaunchTiming>;
	/** The run's payload; rejects if permit acquisition, admission, or the run body fails. */
	readonly result: Promise<AgentToolResult<TaskToolDetails>>;

	/**
	 * Acquire a permit, then run `body` and release the permit when it settles.
	 * `retire` kills the agent a discarded run registered, once that run settles.
	 */
	constructor(
		permit: SpawnPermit,
		body: (run: SpawnRunBody) => Promise<AgentToolResult<TaskToolDetails>>,
		readonly identity: SpawnIdentity,
		retire?: () => Promise<void>,
	) {
		this.#retire = retire;
		this.#permit = permit;
		const invokedAt = Date.now();
		this.started = permit.acquire(this.#controller.signal).then(() => ({ invokedAt, acquiredAt: Date.now() }));
		if (this.identity.detached) {
			// A detached run is job-backed: the permit may be held before its job
			// exists (speculative launch), so the gate, not the permit, decides
			// when the body may start. Discarding or cancelling settles it so a
			// body parked here releases the permit instead of waiting forever.
			this.#onAdmissionAbort = () => {
				this.#closeAdmissionGate();
				this.#admission.reject(this.#controller.signal.reason ?? new Error("Spawn run aborted before admission"));
			};
			if (this.#controller.signal.aborted) this.#onAdmissionAbort();
			else this.#controller.signal.addEventListener("abort", this.#onAdmissionAbort, { once: true });
			// The body and `admit` both observe the gate; keep a pre-body rejection quiet.
			void this.#admission.promise.catch(() => {});
		}
		this.result = this.started.then(async timing => {
			try {
				if (this.identity.detached) await this.#admission.promise;
				return await body({
					signal: this.#controller.signal,
					timing,
					onUpdate: update => {
						this.#lastUpdate = update;
						return this.#onUpdate?.(update);
					},
					onArtifactsRetained: cleanup => {
						if (this.#onArtifactsRetained) this.#onArtifactsRetained(cleanup);
						else if (this.#discarded) void cleanup();
						else this.#retainedCleanup = cleanup;
					},
					tools: this.tools,
				});
			} finally {
				const jobSettled = this.#jobSettled;
				this.#jobSettled = undefined;
				// The next detached run must not acquire this permit before the
				// current job stops occupying its background execution slot.
				if (jobSettled) void jobSettled.then(() => permit.release());
				else permit.release();
			}
		});
		// Close the tap once the run settles. The rejection handler also keeps an
		// unadopted run quiet: owners await `result` only after adoption, and a
		// discarded run is never awaited.
		const closeTools = () => this.tools.close();
		void this.result.then(closeTools, closeTools);
	}

	/** Bind the adopting owner: its abort cancels the run, and buffered progress/artifacts flush to it. */
	attach(owner: SpawnRunOwner): void {
		const signal = owner.signal;
		if (signal?.aborted) this.#controller.abort(signal.reason);
		else if (signal) {
			const onAbort = () => this.#controller.abort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			// The owner signal can outlive the run (a session- or job-scoped signal that never
			// aborts); drop the listener once the run settles so the signal does not pin it.
			const detach = () => signal.removeEventListener("abort", onAbort);
			void this.result.then(detach, detach);
		}
		this.#onUpdate = owner.onUpdate;
		if (this.#lastUpdate) void owner.onUpdate?.(this.#lastUpdate);
		this.#onArtifactsRetained = owner.onArtifactsRetained;
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) {
			if (owner.onArtifactsRetained) owner.onArtifactsRetained(retained);
			else void retained();
		}
	}

	/**
	 * Let a detached run's body start: run the owning job's admission and
	 * settle the gate only on success, so a refused (or cancelled) admission
	 * never reaches the executor and releases the permit through `result`.
	 * The gate is awaited afterwards too: a cancellation that landed while
	 * `confirm` was in flight (a worker's admission is a round trip) already
	 * rejected it, so the caller observes the abort instead of reporting a
	 * start that never happens.
	 */
	async admit(confirm: AsyncJobRunContext["markRunning"], jobSettled: Promise<void> | undefined): Promise<void> {
		if (!this.#admissionSettled) {
			try {
				await this.#permit.admit(this.#controller.signal, confirm);
			} catch (error) {
				this.#closeAdmissionGate();
				this.#admission.reject(error);
				throw error;
			}
			if (!this.#admissionSettled) {
				this.#jobSettled = jobSettled;
				this.#closeAdmissionGate();
				this.#admission.resolve();
			}
		}
		await this.#admission.promise;
	}

	/** Settle the admission gate once, dropping its abort listener. */
	#closeAdmissionGate(): void {
		if (this.#admissionSettled) return;
		this.#admissionSettled = true;
		if (this.#onAdmissionAbort) this.#controller.signal.removeEventListener("abort", this.#onAdmissionAbort);
	}

	/**
	 * Abort an unadopted run, drop anything it retained, and retire its agent
	 * once the run settles: nothing ever consumes its result, so the agent must
	 * not stay behind as a resumable (later `parked`) agent nobody reports on.
	 */
	discard(reason: string): void {
		if (this.#discarded) return;
		this.#discarded = true;
		this.#controller.abort(new Error(reason));
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) void retained();
		const retire = this.#retire;
		if (retire) void this.result.then(retire, retire);
	}
}
