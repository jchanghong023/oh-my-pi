import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { prompt } from "@oh-my-pi/pi-utils";
import taskGoalContextPrompt from "../prompts/goals/task-goal-context.md" with { type: "text" };
import { createCustomMessage } from "./messages";
import type { TaskGoalState } from "./task-goal";

/**
 * `customType` of the hidden, call-local goal reminder restored beside the
 * standing compaction summary. It is never a transcript row: callers insert it
 * only into the projected message list of the next model request.
 */
export const TASK_GOAL_CONTEXT_TYPE = "task-goal-context";

function isTaskGoalContext(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === TASK_GOAL_CONTEXT_TYPE;
}

/**
 * Restore the active session goal as hidden model context after a compaction.
 *
 * Must run immediately before a model call (a `beforeModelCall` hook): the
 * projected list then contains the committed compaction summary, but provider
 * conversion, token accounting, and the request itself happen afterwards. The
 * goal is appended outside all retained history, including an Anthropic
 * provider-native summary followed by its signed retained assistant turn.
 *
 * Every call replaces the previous slot, so repeated requests and immediate
 * auto-continuations carry exactly one copy, never an accumulated one. With no
 * goal, or before any compaction has committed, the input array is returned
 * untouched unless it still carries a stale slot from an earlier call in the
 * same run (for example a clear that raced the next request).
 */
export function withCompactedTaskGoal(messages: AgentMessage[], state: TaskGoalState | undefined): AgentMessage[] {
	const objective = state?.objective;
	const hasGoal = objective !== undefined && objective.length > 0;
	let compactionIndex = -1;
	let slotIndex = -1;
	// One scan for both facts; stop as soon as the required pair is known.
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (slotIndex < 0 && isTaskGoalContext(message)) slotIndex = i;
		if (hasGoal && compactionIndex < 0 && message.role === "compactionSummary") compactionIndex = i;
		if (slotIndex >= 0 && (!hasGoal || compactionIndex >= 0)) break;
	}

	if (!hasGoal || compactionIndex < 0) {
		if (slotIndex < 0) return messages;
		const cleaned = messages.slice();
		for (let i = cleaned.length - 1; i >= 0; i--) {
			if (isTaskGoalContext(cleaned[i]!)) cleaned.splice(i, 1);
		}
		return cleaned;
	}

	const reminder = createCustomMessage(
		TASK_GOAL_CONTEXT_TYPE,
		prompt.render(taskGoalContextPrompt, { objective: objective! }),
		false,
		{ version: state!.version },
		new Date().toISOString(),
		"agent",
	);
	markPerCallContextMessage(reminder);

	if (slotIndex < 0) return messages.concat(reminder);
	const next = messages.slice();
	next[slotIndex] = reminder;
	// A stale duplicate can only predate the one just replaced.
	for (let i = slotIndex - 1; i >= 0; i--) {
		if (isTaskGoalContext(next[i]!)) next.splice(i, 1);
	}
	return next;
}
