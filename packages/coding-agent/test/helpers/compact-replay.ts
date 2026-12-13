/**
 * Replays a recorded tool-coverage session through a real `InteractiveMode`.
 *
 * The recording is never executed: every tool call is delivered as the same
 * session events the live session would emit, in recorded order. The helper
 * owns the run lifecycle, the transcript append, the todo HUD update and the
 * frame barrier; callers inspect frames through `onFrame`.
 */
import { isAbsolute } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { EVAL_STATE_CONTEXT_TYPE } from "../../src/eval/state";
import type { InteractiveMode } from "../../src/modes/interactive-mode";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../../src/session/async-job-delivery";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "../../src/session/exit-diagnostics";
import type { AgentSessionEvent } from "../../src/session/agent-session-events";
import type { AgentSession } from "../../src/session/agent-session";
import { loadSessionFile } from "../../src/session/session-loader";
import {
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "../../src/session/transcript/messages";
import { customMessageEntryMessage } from "../../src/session/transcript/transcript-entry";
import { jobResultOf, JOB_RESULT_CUSTOM_TYPE } from "../../src/session/transcript/tool-execution";
import { sessionMessagePersistenceKey } from "../../src/session/turn-persistence";
import { committedTodoPhases } from "../../src/tools/todo";
import type { ModeTerminal } from "./mode-terminal";

const fixtureDir = `${import.meta.dir}/../fixtures/tui-replay/tool-coverage`;
const toolUpdateType = "tool_execution_update";
/**
 * Context snapshots the loader appends to the model context; none of them are
 * emitted as session messages, so they stay out of the replay's event stream.
 */
const contextSnapshotTypes = new Set([
	EVAL_STATE_CONTEXT_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
]);
/** Fixed-size, Unicode-safe chunks: no timers or provider pacing in the replay. */
const chunkSize = 48;

export interface ReplayFixture {
	mode: InteractiveMode;
	session: AgentSession;
	term: ModeTerminal;
}

export interface ReplayFrame {
	phase: "start" | "result" | "thinking" | "text" | "end" | "user" | "idle" | "job" | "retry" | "custom";
	/** Tool name for tool frames, otherwise the phase's subject (`thinking`, `text`,
	 * `assistant`, `user`, `idle` or a custom type). */
	name: string;
	/** Tool-call id for tool frames, assistant `responseId` (or an ordinal) for assistant frames. */
	id: string;
	/** Completed tool results so far; a `result` frame is emitted after the increment. */
	completed: number;
	/** Milliseconds since epoch. */
	time: number;
	/** Recorded message behind the frame; absent on `idle`. */
	message?: AgentMessage;
}

interface CallState {
	call: ToolCall;
	message: AssistantMessage;
	turn: number;
	started: boolean;
	done: boolean;
	/** `call.arguments` is authoritative; recorded `data.args` is a truncated log. */
	args: unknown;
}

function fail(why: string): never {
	throw new Error(`compact replay: ${why}`);
}

function timestampOf(value: unknown): number {
	if (typeof value === "number") return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function entryTime(entry: { timestamp?: unknown }, data?: Record<string, unknown>): number {
	return timestampOf(data?.startedAt) || timestampOf(entry.timestamp);
}

function messageId(message: AgentMessage, ordinal: number): string {
	if (
		message.role === "assistant" &&
		"responseId" in message &&
		typeof message.responseId === "string" &&
		message.responseId
	) {
		return message.responseId;
	}
	return `${message.role}-${message.timestamp}-${ordinal}`;
}

/** Cumulative assistant snapshot: blocks after `through` have not arrived yet. */
function partialMessage(
	message: AssistantMessage,
	through: number,
	revealed: ReadonlyMap<number, string>,
): AssistantMessage {
	const content = message.content.slice(0, through + 1).map((block, index) => {
		const prefix = revealed.get(index);
		if (block.type === "thinking" && prefix !== undefined) return { ...block, thinking: prefix };
		if (block.type === "text" && prefix !== undefined) return { ...block, text: prefix };
		return block;
	});
	return { ...message, content };
}

function chunks(text: string): string[] {
	const chars = Array.from(text);
	const parts: string[] = [];
	for (let index = 0; index < chars.length; index += chunkSize) {
		parts.push(chars.slice(index, index + chunkSize).join(""));
	}
	return parts;
}

export async function replayCompact(
	fixture: ReplayFixture,
	recording: string,
	onFrame: (frame: ReplayFrame) => Promise<void>,
): Promise<void> {
	const { mode, session } = fixture;
	await mode.init({ suppressWelcomeIntro: true });
	mode.setToolActivity("compact");
	void mode.getUserInput();

	const { entries } = await loadSessionFile(isAbsolute(recording) ? recording : `${fixtureDir}/${recording}`);
	const dispatch = (event: AgentSessionEvent) => mode.eventController.dispatchSessionEvent(event);
	const frame = async (value: ReplayFrame) => {
		await mode.shell.nextFrame();
		await onFrame(value);
	};

	const calls = new Map<string, CallState>();
	const recordedResults = entries.filter(
		entry => entry.type === "message" && entry.message.role === "toolResult",
	).length;

	let completed = 0;
	let running = 0;
	let lastTime = 0;
	let messageOrdinal = 0;
	let turnOrdinal = 0;
	let agentOpen = false;
	// Direct event delivery bypasses AgentSession's live model loop.
	Object.defineProperty(session, "isRunActive", { configurable: true, get: () => agentOpen });
	let turnOpen = false;
	let turnMessage: AssistantMessage | undefined;
	let recovered: { entryId: string; message: AssistantMessage } | undefined;
	let turnResults: ToolResultMessage[] = [];
	let runMessages: AgentMessage[] = [];

	const closeTurn = async () => {
		if (!turnOpen) return;
		if (!turnMessage) fail("turn_end without an assistant message");
		await dispatch({ type: "turn_end", message: turnMessage, toolResults: turnResults });
		turnOpen = false;
		turnMessage = undefined;
		turnResults = [];
	};

	const closeAgent = async () => {
		if (!agentOpen) return;
		agentOpen = false;
		await dispatch({ type: "agent_end", messages: runMessages });
		runMessages = [];
	};

	const callState = (id: string, where: string): CallState => {
		const state = calls.get(id);
		if (!state) fail(`${where} ${id} has no recorded toolCall`);
		if (state.done) fail(`${where} ${id} arrived after its result`);
		return state;
	};

	try {
		for (const entry of entries) {
			if (entry.type === "custom") {
				const { customType } = entry;
				const job = jobResultOf(entry);
				if (job) {
					const { toolCallId, toolName, result } = job;
					const state = calls.get(toolCallId);
					if (!state?.done) fail(`job ${toolCallId} completed before launch`);
					session.sessionManager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, job);
					await dispatch({
						type: "tool_execution_update",
						toolCallId,
						toolName,
						args: state.args,
						partialResult: result,
					});
					await frame({ phase: "job", id: toolCallId, name: toolName, completed, time: entryTime(entry) });
					continue;
				}
				// `custom` entries are transcript metadata as a class: no visible message
				// for the replay to deliver, so extension metadata needs no per-type list.
				if (customType !== TOOL_EXECUTION_START_CUSTOM_TYPE && customType !== toolUpdateType) continue;
				const data = entry.data;
				if (!isRecord(data) || typeof data.toolCallId !== "string") fail(`invalid ${customType} record`);
				const id = data.toolCallId;
				const state = callState(id, customType);
				if (state.turn !== turnOrdinal) fail(`${customType} ${id} is outside its assistant turn`);
				if (customType === TOOL_EXECUTION_START_CUSTOM_TYPE) {
					if (state.started) fail(`duplicate tool start ${id}`);
					state.started = true;
					running++;
					lastTime = entryTime(entry, data);
					await dispatch({
						type: "tool_execution_start",
						toolCallId: id,
						toolName: state.call.name,
						args: state.args,
						intent: typeof data.intent === "string" ? data.intent : state.call.intent,
					});
					await frame({
						phase: "start",
						name: state.call.name,
						id,
						completed,
						time: lastTime,
						message: state.message,
					});
					continue;
				}
				if (!state.started || !running) fail(`tool update ${id} has no running call`);
				if (!("partialResult" in data) && !("result" in data)) fail(`tool update ${id} has no partial result`);
				await dispatch({
					type: "tool_execution_update",
					toolCallId: id,
					toolName: state.call.name,
					args: state.args,
					partialResult: data.partialResult ?? data.result,
				});
				await mode.shell.nextFrame();
				continue;
			}
			if (entry.type === "custom_message") {
				// Only the delivered custom message kinds are replayed as session events;
				// context snapshots are loader-owned and never emitted. Anything else is
				// an unrecognized message kind and must fail instead of being dropped.
				if (contextSnapshotTypes.has(entry.customType)) continue;
				if (entry.customType !== ASYNC_RESULT_MESSAGE_TYPE) fail(`unrecognized custom_message ${entry.customType}`);
				const message = customMessageEntryMessage(entry);
				if (!message) fail(`invalid custom_message ${entry.customType}`);
				const time = entryTime(entry);
				lastTime = time;
				const id = messageId(message, messageOrdinal++);
				await dispatch({ type: "message_start", message });
				session.agent.appendMessage(message);
				session.sessionManager.appendMessage(message);
				await dispatch({ type: "message_end", message });
				// A recorded context/notice message is not part of the model run's
				// outcome: `agent_end.messages` must still end on the last assistant turn.
				await frame({ phase: "custom", name: entry.customType, id, completed, time, message });
				continue;
			}
			if (entry.type !== "message") continue;
			const { message } = entry;
			// Subagent recordings can carry extra non-standard roles; they are not part of this replay.
			if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
			const time = entryTime(entry);
			lastTime = time;
			const ordinal = messageOrdinal++;

			if (message.role === "user") {
				await closeTurn();
				await closeAgent();
				await dispatch({ type: "message_start", message });
				session.agent.appendMessage(message);
				session.sessionManager.appendMessage(message);
				await dispatch({ type: "message_end", message });
				runMessages.push(message);
				await frame({
					phase: "user",
					name: "user",
					id: `user-${message.timestamp}-${ordinal}`,
					completed,
					time,
					message,
				});
				agentOpen = true;
				await dispatch({ type: "agent_start" });
				continue;
			}

			if (message.role === "assistant") {
				await closeTurn();
				turnOrdinal++;
				await dispatch({ type: "turn_start" });
				turnOpen = true;
				turnMessage = message;
				turnResults = [];
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					if (calls.has(block.id)) fail(`duplicate toolCall ${block.id}`);
					calls.set(block.id, {
						call: block,
						message,
						turn: turnOrdinal,
						started: false,
						done: false,
						args: block.arguments,
					});
				}
				const id = messageId(message, ordinal);
				// The persisted message is complete, but the live stream must grow from empty.
				await dispatch({ type: "message_start", message: { ...message, content: [] } });
				const revealed = new Map<number, string>();
				for (let index = 0; index < message.content.length; index++) {
					const block = message.content[index]!;
					if (block.type !== "thinking" && block.type !== "text") continue;
					const kind = block.type;
					const content = kind === "thinking" ? block.thinking : block.text;
					revealed.set(index, "");
					const startPartial = partialMessage(message, index, revealed);
					const startEvent: AssistantMessageEvent =
						kind === "thinking"
							? { type: "thinking_start", contentIndex: index, partial: startPartial }
							: { type: "text_start", contentIndex: index, partial: startPartial };
					await dispatch({ type: "message_update", message: startPartial, assistantMessageEvent: startEvent });
					let shown = "";
					for (const delta of chunks(content)) {
						shown += delta;
						revealed.set(index, shown);
						const partial = partialMessage(message, index, revealed);
						const deltaEvent: AssistantMessageEvent =
							kind === "thinking"
								? { type: "thinking_delta", contentIndex: index, delta, partial }
								: { type: "text_delta", contentIndex: index, delta, partial };
						await dispatch({ type: "message_update", message: partial, assistantMessageEvent: deltaEvent });
						await frame({ phase: kind, name: kind, id, completed, time, message: partial });
					}
					revealed.set(index, content);
					const partial = partialMessage(message, index, revealed);
					const endEvent: AssistantMessageEvent =
						kind === "thinking"
							? { type: "thinking_end", contentIndex: index, content, partial }
							: { type: "text_end", contentIndex: index, content, partial };
					await dispatch({ type: "message_update", message: partial, assistantMessageEvent: endEvent });
				}
				// Providers can finish without streaming tool arguments. The final message
				// still contains every declared call, including the first read in a group.
				const streamed = message;
				if (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse") {
					await dispatch({
						type: "message_update",
						message: streamed,
						assistantMessageEvent: { type: "done", reason: message.stopReason, message: streamed },
					});
				} else {
					await dispatch({
						type: "message_update",
						message: streamed,
						assistantMessageEvent: { type: "error", reason: message.stopReason, error: streamed },
					});
				}
				session.agent.appendMessage(message);
				const entryId = session.sessionManager.appendMessage(message);
				await dispatch({ type: "message_end", message });
				runMessages.push(message);
				// The live session decides retry transitions while handling message_end,
				// before the next render. Emit them in the same pair so the `end` frame
				// never observes a stale retry row that the real UI has already cleared.
				let retryPhase: string | undefined;
				if (message.retryRecovery?.status === "recovered") {
					// Attempts are persisted, but the actual backoff policy isn't. Exercise
					// the live recovery transition without inventing a provider delay.
					recovered = { entryId, message };
					const attempt = message.retryRecovery.attempt;
					await dispatch({
						type: "auto_retry_start",
						attempt,
						maxAttempts: attempt,
						delayMs: 0,
						errorMessage: message.errorMessage ?? "",
					});
					retryPhase = "simulated backoff";
				} else if (recovered?.message.retryRecovery) {
					const { retryRecovery } = recovered.message;
					await dispatch({
						type: "auto_retry_end",
						success: true,
						attempt: retryRecovery.attempt,
						retryErrors: [
							{
								entryId: recovered.entryId,
								persistenceKey: sessionMessagePersistenceKey(recovered.message),
								note: retryRecovery.note,
								retryRecovery,
							},
						],
					});
					recovered = undefined;
					retryPhase = "recovered";
				}
				await frame({ phase: "end", name: "assistant", id, completed, time, message });
				if (retryPhase) await frame({ phase: "retry", name: retryPhase, id, completed, time, message });
				continue;
			}

			const { toolCallId, toolName, content, details, isError } = message;
			const state = callState(toolCallId, "tool result");
			if (!state.started) fail(`tool result ${toolName} ${toolCallId} has no start`);
			if (state.turn !== turnOrdinal) fail(`tool result ${toolCallId} is outside its assistant turn`);
			state.done = true;
			running--;
			// In a live turn the todo tool commits its state before emitting this result.
			const phases = toolName === "todo" && !isError ? committedTodoPhases(message) : undefined;
			if (phases) session.setTodoPhases(phases);
			await dispatch({
				type: "tool_execution_end",
				toolCallId,
				toolName,
				result: { content, details },
				isError,
			});
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
			await dispatch({ type: "message_end", message });
			runMessages.push(message);
			turnResults.push(message);
			completed++;
			await frame({ phase: "result", name: toolName, id: toolCallId, completed, time, message });
		}

		if (running) fail(`${running} tool call(s) never produced a result`);
		if (completed !== recordedResults) fail(`${completed} results replayed, ${recordedResults} recorded`);
		for (const [id, state] of calls) {
			if (!state.started || !state.done) fail(`tool call ${id} is not start/result paired`);
		}
		await closeTurn();
		await closeAgent();
	} finally {
		Reflect.deleteProperty(session, "isRunActive");
	}
	await frame({ phase: "idle", name: "idle", id: "idle", completed, time: lastTime });
}
