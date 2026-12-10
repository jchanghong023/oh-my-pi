import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type ApprovalRecordSink, recordToolApprovalResolved } from "../session/tool-approval-records";
import type { GoalAutopilotCompletionRequest } from "./runtime";

/**
 * Per-batch authorization for an unattended `/goal-autopilot` goal.
 *
 * The owning session mints one request per real provider response's tool batch
 * and tags the `AgentToolContext` built for those calls. Tools read only that
 * exact tag, so a delayed tool, subagent, autolearn/advisor call, or any context
 * created outside the batch can never inherit a newer authorization.
 */
export interface GoalAutopilotRun {
	goalId: string;
	sessionGeneration: number;
	/** A request that already attempted completion and must review before a later attempt finishes. */
	review?: GoalAutopilotRequest;
	/** Most recent request for this run; an older request is no longer current. */
	currentRequest?: GoalAutopilotRequest | GoalAutopilotCompletionRequest;
}

export class GoalAutopilotRequest {
	constructor(
		readonly run: GoalAutopilotRun,
		readonly isCurrent: () => boolean,
		readonly flushUsage: () => Promise<void>,
		/** Identity of an earlier-reviewed completion in this same batch; ordinary scope by default. */
		private readonly completionCurrent: () => boolean = isCurrent,
	) {}

	/** Whether this exact batch may still finish an earlier-reviewed goal after the budget edge. */
	isCompletionCurrent(): boolean {
		return this.completionCurrent();
	}

	/** Re-check after accounting so usage exhaustion revokes this authorization. */
	async currentAfterUsage(): Promise<boolean> {
		if (!this.isCurrent()) return false;
		await this.flushUsage();
		return this.isCurrent();
	}

	async approve(
		sink: ApprovalRecordSink | undefined,
		toolCallId: string,
		toolName: string,
		signal?: AbortSignal,
		completingGoal = false,
	): Promise<void> {
		// Only the real completion tool can account for this response and finish atomically.
		// A separate flush here could exhaust the budget and revoke its request first.
		const current =
			!signal?.aborted &&
			(completingGoal && hasEarlierGoalAutopilotReview(this)
				? this.isCompletionCurrent()
				: await this.currentAfterUsage());
		if (!current || signal?.aborted) throw new Error("Goal Autopilot run is no longer active.");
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

export function hasEarlierGoalAutopilotReview(request: GoalAutopilotRequest | GoalAutopilotCompletionRequest): boolean {
	return request.run.review !== undefined && request.run.review !== request;
}

/** Non-enumerable tag carried by exactly one batch's tool context. */
export const GOAL_AUTOPILOT_REQUEST: unique symbol = Symbol("oh-my-pi.goalAutopilotRequest");

/** Ask-only scope for a delivered `/task-goal`; never grants tool approvals. */
export const TASK_GOAL_ASK_REQUEST: unique symbol = Symbol("oh-my-pi.taskGoalAskRequest");

export interface TaskGoalAskRequest {
	readonly scope: object;
	isCurrent(): boolean;
}

declare module "@oh-my-pi/pi-agent-core" {
	interface AgentToolContext {
		[GOAL_AUTOPILOT_REQUEST]?: GoalAutopilotRequest | GoalAutopilotCompletionRequest;
		[TASK_GOAL_ASK_REQUEST]?: TaskGoalAskRequest;
	}
}

/**
 * Attach the request to the context built for its own tool batch. A symbol key
 * keeps it out of spreads, JSON, transcript rendering, and tool arguments.
 */
export function attachGoalAutopilotRequest(
	context: AgentToolContext,
	request: GoalAutopilotRequest | GoalAutopilotCompletionRequest,
): void {
	Object.defineProperty(context, GOAL_AUTOPILOT_REQUEST, {
		value: request,
		enumerable: false,
		configurable: true,
	});
}

/** The unattended request authorizing this exact tool context, if any. */
export function goalAutopilotRequest(context?: AgentToolContext): GoalAutopilotRequest | undefined {
	const request = context?.[GOAL_AUTOPILOT_REQUEST];
	if (request instanceof GoalAutopilotRequest) return request;
	// A capped batch is completion-only: no local approval or autopilot channel.
	// Exposing an unavailable source makes `ask` and other non-completion
	// consumers stop instead of opening an ordinary form or minting authority.
	if (request !== undefined) {
		return new GoalAutopilotRequest(
			request.run,
			() => false,
			async () => {},
			() => request.isCurrent(),
		);
	}
	return undefined;
}

/** Budget-limited completion scope: finishes a review but grants no local approvals. */
export function goalAutopilotCompletionRequest(context?: AgentToolContext): GoalAutopilotCompletionRequest | undefined {
	const request = context?.[GOAL_AUTOPILOT_REQUEST];
	return request !== undefined && !(request instanceof GoalAutopilotRequest) ? request : undefined;
}
