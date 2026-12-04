import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentMessage, AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { prompt } from "@oh-my-pi/pi-utils";
import { MAGIC_KEYWORDS, renderOrchestrateNotice } from "../modes/magic-keywords";
import goalAutoOrchestratePrompt from "../prompts/goals/goal-auto-orchestrate.md" with { type: "text" };
import { type ApprovalRecordSink, recordToolApprovalResolved } from "../session/tool-approval-records";
import type { CustomMessage } from "../session/transcript/messages";
import {
	attachGoalAutopilotRequest,
	GoalAutopilotRequest,
	type GoalAutopilotRun,
	hasEarlierGoalAutopilotReview,
} from "./request-context";
import { GoalAutopilotCompletionRequest } from "./runtime";
import type { LocalGoalModeState } from "./state";

/** Persisted/displayed provenance of the unattended Autopilot directive. */
export const GOAL_AUTO_ORCHESTRATE_CONTEXT_SOURCE = "goal-auto-orchestrate";
/** Hidden custom-message type carrying the scoped directive. */
export const GOAL_AUTO_ORCHESTRATE_CONTEXT_TYPE = "goal-auto-orchestrate-context";

const orchestrateKeyword = MAGIC_KEYWORDS.find(keyword => keyword.id === "orchestrate")!;

/**
 * Tools whose availability changes the rendered orchestration rules. Keep in
 * sync with the `tools "..."` conditionals in `orchestrate-notice.md`; the
 * directive cache must refresh when any of them appears or disappears.
 */
const orchestrateNoticeTools = ["bash", "edit", "lsp", "task", "todo", "wait", "write"] as const;

function orchestrateToolMask(tools: readonly string[]): number {
	let mask = 0;
	for (let index = 0; index < orchestrateNoticeTools.length; index += 1) {
		if (tools.includes(orchestrateNoticeTools[index]!)) mask |= 1 << index;
	}
	return mask;
}

/** Whether a state may carry the unattended directive into the provider request. */
export function canBuildGoalAutoOrchestrateNotice(state: LocalGoalModeState | undefined): state is LocalGoalModeState {
	return state?.autoOrchestrate === true && state.enabled && state.mode === "active" && state.goal.status === "active";
}

/**
 * Render the durable directive for one active Autopilot goal. The orchestration
 * rules ride only when every capability they require is callable, so the notice
 * never advertises an unavailable tool.
 */
export function buildGoalAutoOrchestrateMessage(
	state: LocalGoalModeState | undefined,
	tools: readonly string[],
): CustomMessage | undefined {
	if (!canBuildGoalAutoOrchestrateNotice(state)) return undefined;
	const orchestrateRules = orchestrateKeyword.requires.every(tool => tools.includes(tool))
		? renderOrchestrateNotice({ tools }, { authority: "user" })
		: undefined;
	return {
		role: "custom",
		customType: GOAL_AUTO_ORCHESTRATE_CONTEXT_TYPE,
		// Preserve the saved objective verbatim, including whitespace and templates.
		content: prompt.render(goalAutoOrchestratePrompt, {
			objective: state.goal.objective,
			orchestrateRules,
		}),
		display: false,
		attribution: "user",
		details: { source: GOAL_AUTO_ORCHESTRATE_CONTEXT_SOURCE, goalId: state.goal.id },
		timestamp: Date.now(),
	};
}

/** Persisted reminders written by older builds are dropped, not replayed. */
export function isGoalAutoOrchestrateContext(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === GOAL_AUTO_ORCHESTRATE_CONTEXT_TYPE;
}

interface GoalAutopilotSessionHost {
	getState(): LocalGoalModeState | undefined;
	sessionGeneration(): number;
	promptGeneration(): number;
	isDisposed(): boolean;
	isStreaming(): boolean;
	isMain(): boolean;
	enabledTools(): readonly string[];
	flushUsage(): Promise<void>;
}

/** The prompt whose call chain may mint the next tool-batch request. */
interface GoalAutopilotAdmission {
	run: GoalAutopilotRun;
	sessionGeneration: number;
	promptGeneration: number;
	signal: AbortSignal | undefined;
}

type BatchRequest = GoalAutopilotRequest | GoalAutopilotCompletionRequest;

/**
 * Request whose ordinary authorization is strict active. A run can pass the
 * budget limit between model calls while the same response still owns its tool
 * batch: its separate completion predicate keeps an earlier-reviewed
 * completion authorized across that edge, while every other call is denied.
 */
class GoalAutopilotScopedRequest extends GoalAutopilotRequest {
	constructor(
		run: GoalAutopilotRun,
		isCurrent: () => boolean,
		flushUsage: () => Promise<void>,
		liveCurrent: () => boolean,
		private readonly getState: () => LocalGoalModeState | undefined,
	) {
		super(run, isCurrent, flushUsage, liveCurrent);
	}

	override async approve(
		sink: ApprovalRecordSink | undefined,
		toolCallId: string,
		toolName: string,
		signal?: AbortSignal,
		completingGoal = false,
	): Promise<void> {
		if (signal?.aborted) throw new Error("Goal Autopilot run is no longer active.");
		const budgetLimited = this.getState()?.goal.status === "budget-limited";
		if (budgetLimited) {
			// Budget-limited responses may finish an already reviewed goal, nothing else.
			if (!completingGoal || !hasEarlierGoalAutopilotReview(this) || !this.isCompletionCurrent()) {
				throw new Error("Goal Autopilot budget is exhausted; only goal completion is authorized.");
			}
			if (sink) {
				await recordToolApprovalResolved(sink, {
					toolCallId,
					toolName,
					approved: true,
					reason: "goal-autopilot",
					by: "local",
				});
			}
			return;
		}
		// The completion tool accounts for this response itself and must not be
		// revoked by an early flush. Every other call is re-checked after usage.
		const current =
			completingGoal && hasEarlierGoalAutopilotReview(this)
				? this.isCompletionCurrent()
				: await this.currentAfterUsage();
		if (!current || signal?.aborted) throw new Error("Goal Autopilot run is no longer active.");
		// The flush above may have exhausted the budget. Only a reviewed
		// completion keeps authorization at that exact boundary.
		if (this.getState()?.goal.status === "budget-limited") {
			if (!completingGoal || !hasEarlierGoalAutopilotReview(this)) {
				throw new Error("Goal Autopilot budget is exhausted; only goal completion is authorized.");
			}
			if (!this.isCompletionCurrent()) throw new Error("Goal Autopilot run is no longer active.");
		}
		if (sink) {
			await recordToolApprovalResolved(sink, {
				toolCallId,
				toolName,
				approved: true,
				reason: "goal-autopilot",
				by: "local",
			});
		}
	}
}

/**
 * Volatile provenance for `/goal-autopilot`: one run per goal id plus session
 * generation, one admitted prompt at a time, and one request per real provider
 * response's tool batch.
 *
 * Batch identity is the loop-owned `ToolCallContext.toolCalls` array object.
 * It changes for every assistant response, is not selectable from model
 * arguments, and is shared by concurrent calls of one batch. The request rides
 * that batch's `AgentToolContext` as a non-enumerable symbol, so a delayed
 * tool, subagent, advisor/autolearn call, or any later context never inherits
 * a newer authorization.
 */
export class GoalAutopilotSession {
	#run: GoalAutopilotRun | undefined;
	#admission = new AsyncLocalStorage<GoalAutopilotAdmission | undefined>();
	/** The admission whose prompt may currently mint batches; older async owners are stale. */
	#currentAdmission: GoalAutopilotAdmission | undefined;
	#launch: { token: object; previousGoalId?: string; sessionGeneration: number } | undefined;
	/** One request per tool-batch array identity; a stale hit stays stale. */
	readonly #batchRequests = new WeakMap<object, BatchRequest>();
	/**
	 * Directive snapshot for the live goal and notice-relevant tool availability,
	 * so long tool loops reuse one message while toggles refresh it.
	 */
	#notice: { goalId: string; orchestrationAvailable: boolean; toolMask: number; message: CustomMessage } | undefined;

	constructor(private readonly host: GoalAutopilotSessionHost) {}

	/** Only the new objective may claim its goal while a UI launch is waiting. */
	reserveLaunch(token: object): void {
		const previous = this.#reservedLaunch() ? this.#launch?.previousGoalId : this.host.getState()?.goal.id;
		this.#launch = {
			token,
			previousGoalId: previous,
			sessionGeneration: this.host.sessionGeneration(),
		};
	}

	releaseLaunch(token: object): void {
		if (this.#launch?.token === token) this.#launch = undefined;
	}

	#reservedLaunch(): object | undefined {
		const launch = this.#launch;
		if (
			launch?.sessionGeneration === this.host.sessionGeneration() &&
			this.host.getState()?.goal.id !== launch.previousGoalId
		) {
			return launch.token;
		}
	}

	/**
	 * Admit one real prompt/continuation. The admission owns the run and is the
	 * only scope allowed to mint batch requests; starting a new prompt clears the
	 * prior run's current request so every older batch is stale immediately.
	 */
	bindPrompt<T>(operation: () => T, signal?: AbortSignal, launch?: object): T {
		const reserved = this.#reservedLaunch();
		const admission = reserved && reserved !== launch ? undefined : this.#admit(signal);
		if (!admission) {
			return this.#admission.getStore() === undefined ? operation() : this.#admission.run(undefined, operation);
		}
		if (launch) this.releaseLaunch(launch);
		return this.#admission.run(admission, operation);
	}

	/** Child agents may be dispatched inside a parent prompt; never inherit its admission. */
	withoutAdmission<T>(operation: () => T): T {
		if (this.#admission.getStore() === undefined) return operation();
		return this.#admission.run(undefined, operation);
	}

	/**
	 * Tag the tool context built for exactly one batch. Called only by the main
	 * session's production `getToolContext`; direct executors, advisor/autolearn
	 * consumers, and tools without loop metadata stay untagged.
	 */
	bindToolContext(context: AgentToolContext, toolCall?: ToolCallContext): void {
		if (!toolCall?.toolCalls) return;
		const admission = this.#admission.getStore();
		if (!admission) return;
		attachGoalAutopilotRequest(context, this.#batchRequest(admission, toolCall.toolCalls));
	}

	/** Drop or replace the run when the goal leaves the state its requests authorized. */
	stateChanged(previous: LocalGoalModeState | undefined, state: LocalGoalModeState | undefined): void {
		const run = this.#run;
		if (!run) return;
		if (
			!state?.autoOrchestrate ||
			!state.enabled ||
			state.goal.id !== run.goalId ||
			state.goal.status === "complete" ||
			state.goal.status === "dropped"
		) {
			this.#run = undefined;
			return;
		}
		// Raising a spent budget starts a new admission: neither the review nor
		// the capped response may authorize the reopened goal.
		if (state.goal.status === "active" && previous?.goal.status === "budget-limited") {
			this.#run = { goalId: run.goalId, sessionGeneration: run.sessionGeneration };
		}
		// active -> budget-limited keeps this run and its bound response so the
		// completion tool can finish a review that was already attested.
	}

	/** A resume/budget-lift restored unattended execution; older responses stay stale. */
	resume(goalId: string, source: "explicit" | "restored"): void {
		const state = this.host.getState();
		if (
			!this.host.isMain() ||
			this.host.isDisposed() ||
			state?.autoOrchestrate !== true ||
			!state.enabled ||
			state.goal.id !== goalId
		) {
			return;
		}
		const sessionGeneration = this.host.sessionGeneration();
		const currentRun = this.#run?.goalId === goalId && this.#run.sessionGeneration === sessionGeneration;
		// A restored admission that already has a live run keeps its review.
		if (source === "restored" && currentRun) return;
		this.#run = { goalId, sessionGeneration };
	}

	#admit(signal?: AbortSignal): GoalAutopilotAdmission | undefined {
		const state = this.host.getState();
		if (
			signal?.aborted ||
			this.host.isDisposed() ||
			!this.host.isMain() ||
			// A concurrent submission must never revoke the live batch.
			this.host.isStreaming() ||
			state?.autoOrchestrate !== true ||
			!state.enabled ||
			(state.goal.status !== "active" && state.goal.status !== "budget-limited")
		) {
			return;
		}
		const sessionGeneration = this.host.sessionGeneration();
		let run = this.#run;
		if (run?.goalId !== state.goal.id || run.sessionGeneration !== sessionGeneration) {
			run = { goalId: state.goal.id, sessionGeneration };
			this.#run = run;
		}
		// One admitted prompt owns the run: no request from a prior prompt/batch
		// stays current while its replacement is being prepared.
		run.currentRequest = undefined;
		const admission: GoalAutopilotAdmission = {
			run,
			sessionGeneration,
			promptGeneration: this.host.promptGeneration(),
			signal,
		};
		this.#currentAdmission = admission;
		return admission;
	}

	#batchRequest(admission: GoalAutopilotAdmission, toolCalls: ToolCallContext["toolCalls"]): BatchRequest {
		const cached = this.#batchRequests.get(toolCalls);
		// A cache hit is the same response's request, even when it has gone stale.
		// Re-minting would silently widen an old batch back to live authorization.
		if (cached) return cached;
		const request = this.#mintBatchRequest(admission, toolCalls);
		this.#batchRequests.set(toolCalls, request);
		return request;
	}

	#mintBatchRequest(admission: GoalAutopilotAdmission, toolCalls: ToolCallContext["toolCalls"]): BatchRequest {
		const stale = new GoalAutopilotRequest(
			admission.run,
			() => false,
			async () => {},
		);
		if (!this.#admissionCurrent(admission)) return stale;
		const state = this.host.getState();
		if (!state) return stale;
		const run = admission.run;
		const { sessionGeneration, promptGeneration, signal } = admission;
		const capturedStatus = state.goal.status;
		if (capturedStatus === "budget-limited" && !run.review) return stale;

		const liveCurrent = (): boolean => {
			const current = this.host.getState();
			return (
				!signal?.aborted &&
				!this.host.isDisposed() &&
				this.host.isStreaming() &&
				this.#run === run &&
				run.currentRequest === request &&
				this.#batchRequests.get(toolCalls) === request &&
				this.host.sessionGeneration() === sessionGeneration &&
				this.host.promptGeneration() === promptGeneration &&
				current?.autoOrchestrate === true &&
				current.enabled &&
				current.goal.id === run.goalId &&
				(current.goal.status === "active" || current.goal.status === "budget-limited")
			);
		};
		const request: BatchRequest =
			capturedStatus === "budget-limited"
				? new GoalAutopilotCompletionRequest(
						run,
						() => liveCurrent() && this.host.getState()?.goal.status === capturedStatus,
					)
				: new GoalAutopilotScopedRequest(
						run,
						() => liveCurrent() && this.host.getState()?.goal.status === "active",
						() => this.host.flushUsage(),
						liveCurrent,
						() => this.host.getState(),
					);
		run.currentRequest = request;
		return request;
	}

	#admissionCurrent(admission: GoalAutopilotAdmission): boolean {
		if (this.host.isDisposed() || !this.host.isMain() || !this.host.isStreaming() || admission.signal?.aborted) {
			return false;
		}
		if (
			this.#currentAdmission !== admission ||
			this.#run !== admission.run ||
			this.host.sessionGeneration() !== admission.sessionGeneration ||
			this.host.promptGeneration() !== admission.promptGeneration
		) {
			return false;
		}
		const state = this.host.getState();
		return (
			state?.autoOrchestrate === true &&
			state.enabled &&
			state.goal.id === admission.run.goalId &&
			(state.goal.status === "active" || state.goal.status === "budget-limited")
		);
	}

	/**
	 * Prepend the directive for the live goal to one provider request. The
	 * message is request-local: it is never journaled, so a loaded transcript or
	 * a later goal cannot inherit a stale authorization statement.
	 */
	applyNotice(messages: AgentMessage[]): AgentMessage[] {
		const retained = messages.filter(message => !isGoalAutoOrchestrateContext(message));
		if (this.#reservedLaunch()) return retained.length === messages.length ? messages : retained;
		const notice = this.#buildNotice();
		if (!notice) return retained.length === messages.length ? messages : retained;
		// Never insert into the signed retained replay after a native summary.
		if (retained[0]?.role === "compactionSummary" && retained[0].providerPayload?.type === "anthropicCompaction") {
			return [...retained, notice];
		}
		return [notice, ...retained];
	}

	#buildNotice(): CustomMessage | undefined {
		const state = this.host.getState();
		if (!canBuildGoalAutoOrchestrateNotice(state)) {
			this.#notice = undefined;
			return undefined;
		}
		const tools = this.host.enabledTools();
		// Without the gating capability the rendered rules are absent, so only a
		// change that can bring them back belongs in the key.
		const orchestrationAvailable = orchestrateKeyword.requires.every(tool => tools.includes(tool));
		const toolMask = orchestrationAvailable ? orchestrateToolMask(tools) : 0;
		const cached = this.#notice;
		if (
			cached?.goalId === state.goal.id &&
			cached.orchestrationAvailable === orchestrationAvailable &&
			cached.toolMask === toolMask
		) {
			return cached.message;
		}
		const message = buildGoalAutoOrchestrateMessage(state, tools);
		if (message) markPerCallContextMessage(message);
		this.#notice = message ? { goalId: state.goal.id, orchestrationAvailable, toolMask, message } : undefined;
		return message;
	}
}
