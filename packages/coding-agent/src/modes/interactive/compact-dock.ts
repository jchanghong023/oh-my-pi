import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ThinkingContent, ToolCall } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { parseTextSignature } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type Accessor, computed, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { truncate, truncateMiddle, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import type { TspCardStatus } from "@oh-my-pi/pi-wire";
import type { AsyncJobManagerApi } from "../../async/job-manager";
import { jobDisplayLabel } from "../../async/job-label";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import { isLocalAgentSession } from "../../session/agent-session-handle";
import type { AsyncJobSnapshot, AsyncJobSnapshotItem } from "../../session/agent-session-types";
import {
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	TAN_RESULT_MESSAGE_TYPE,
} from "../../session/messages";
import type { SessionContext } from "../../session/session-context";
import { asyncJobId, isSettledJobFrame } from "../../session/transcript/tool-execution";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../session/transcript/thinking-display";
import { isUnansweredAskTimeout } from "../../tools/details/ask";
import { type CoordinationDetails, isOpenWaitDetails, type JobSnapshot } from "../../tools/details/wait";
import { backgroundSpec } from "../../ui/dock/status";
import { isWorkingStoppable, type WorkingSpec, workingLabel } from "../../ui/dock/working";
import { keyLabel } from "../../ui/keys/hints";
import { activityClock, activitySummary } from "../../ui/overlays/pickers/agent-hub-model";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";
import { compactDisplayPath, CompactFileDiff, compactTurnPrompt } from "../compact-file-diff";
import { cleanLine, compactActionTarget, compactBashWork, compactFileSummary } from "../compact-tool-summary";
import type { CompactDockEvent } from "../controllers/event-controller";
import { decodeStreamedToolArgs } from "../controllers/tool-args-reveal";
import type { InteractiveModeContext, RenderInitialMessagesOptions } from "../types";
import { toolCallSummary } from "../view-model/overlays/agent-activity";
import { turnElapsedMs, TurnUsageTally } from "../view-model/overlays/usage-row";
import { COMPACT_TAG_WIDTH, type CompactRow, compactIconWidth, mountCompactDock } from "./compact-dock-view";
import type { SessionStatusLine } from "./status-line";
import { canRetryInterruptedTail } from "./working";

type ModelStage = "waiting" | "thinking" | "replying" | "tool-arguments";

const MODEL_WORDS: Record<ModelStage, string> = {
	waiting: "等待模型响应",
	thinking: "思考中",
	replying: "正在回复",
	"tool-arguments": "正在生成工具参数",
};

type ToolCategory = "read" | "exec" | "write" | "call" | "prepare";

const ACTION_WORDS: Record<ToolCategory, string> = {
	read: "正在读取",
	exec: "正在执行",
	write: "正在写入",
	call: "正在调用",
	prepare: "准备调用",
};

/** Cells the block painter draws before a row's text: pad, icon cell, icon gap, tag cell, tag gap. */
function rowLead(width: number): number {
	return (width > 1 ? 1 : 0) + compactIconWidth(currentTheme().symbols) + 1 + COMPACT_TAG_WIDTH + 2;
}

/** Cut a row's text to the budget the painter leaves, so its own truncate never eats content. */
function fitRow(row: CompactRow, width: number): CompactRow {
	return row.text && !row.tool ? { ...row, text: truncateToWidth(row.text, width) } : row;
}

type TrackedCall = {
	id: string;
	name: string;
	args: unknown;
	intent?: string;
	/** Dispatched to the executor; false while the arguments are still streaming. */
	started: boolean;
	/** The call returned but its background job still runs; keep it as current work. */
	background?: boolean;
	/** Jobs and message senders named by an executing wait tool, not by an earlier poll. */
	waitingFor?: readonly JobSnapshot[];
	replyFrom?: readonly string[];
	waitStartedAt?: number;
	waitOffset?: number;
};

type JobState = "running" | "completed" | "failed" | "cancelled";

type JobGroup = {
	id: string;
	label: string;
	role: "wait" | "bg";
	state: JobState;
	active: boolean;
	startedAt?: number;
	deadlineAt?: number;
	endedAt?: number;
	seen: number;
};

type DatedRow = { row: CompactRow; at: number; startedAt?: number };
type CompactToolRow = DatedRow & { id: string; count?: number; operation?: string; openWait?: boolean; jobId?: string };

function editOperation(result: unknown): string | undefined {
	if (!isRecord(result)) return undefined;
	if (typeof result.move === "string" || typeof result.sourcePath === "string") return "move";
	return typeof result.op === "string" ? result.op : undefined;
}

/** A mixed edit has no single operation and must not be grouped with neighboring calls. */
function commonEditOperation(details: unknown): string | null | undefined {
	if (!isRecord(details) || !Array.isArray(details.perFileResults)) return editOperation(details);
	const operation = editOperation(details.perFileResults[0]);
	return details.perFileResults.every(file => editOperation(file) === operation) ? operation : null;
}

const isLiveTool = (status: TspCardStatus): boolean => status === "running" || status === "pending";

function toolRow(
	cwd: string,
	name: string,
	args: unknown,
	calledAt: number,
	status: TspCardStatus,
	details?: unknown,
	startedAt?: number,
	settledAt?: number,
	fullPath = false,
	unanswered = false,
	mixedEdit = false,
): DatedRow {
	const meta = isRecord(details) ? details : undefined;
	const asyncState = isRecord(meta?.async) ? meta.async.state : undefined;
	if (status === "done" || status === "error") {
		if (meta?.cancelled === true || asyncState === "cancelled") status = "cancelled";
		else if (asyncState === "failed" || unanswered) status = "error";
	}
	const backgrounded = status === "done" && asyncState === "running";
	const autoSubmitted = status === "done" && name === "ask" && meta?.timedOut === true;
	const summary = toolCallSummary(name, args);
	const gist = activitySummary(summary);
	const file = compactFileSummary(name, args);
	let target = file?.path;
	let destination: string | undefined;
	let operation: "tool.delete" | "tool.move" | undefined;
	if (name === "edit" || name === "apply_patch") {
		const first = Array.isArray(meta?.perFileResults) ? meta.perFileResults[0] : undefined;
		const result = isRecord(first) ? first : meta;
		const request = file?.edit;
		const source = typeof result?.sourcePath === "string" ? result.sourcePath : undefined;
		const resultPath = typeof result?.path === "string" ? result.path : undefined;
		const move =
			request?.rename ?? (typeof result?.move === "string" ? result.move : source ? resultPath : undefined);
		target ??= request?.path ?? source ?? resultPath;
		if (target && move) {
			destination = compactDisplayPath(cwd, move, fullPath);
			operation = "tool.move";
		} else if ((result?.op ?? request?.op) === "delete") {
			operation = "tool.delete";
		}
	} else if (name === "write" && !target && typeof meta?.resolvedPath === "string") {
		target = meta.resolvedPath;
	}
	const source = target && compactDisplayPath(cwd, target, fullPath);
	const intent = summary.summaryIsToolIntent ? gist : file?.intent;
	const suffix = (file?.countSuffix ?? "") + (intent && intent !== target ? ` · ${intent}` : "");
	const work =
		name === "bash" && status === "done" && meta && asyncState !== "running" ? compactBashWork(cwd, meta) : undefined;
	const targetText = source
		? source + (destination ? ` → ${destination}` : "") + suffix
		: work
			? `${gist} · ${work}`
			: gist;
	const text = unanswered
		? "超时，未作答"
		: autoSubmitted
			? `超时自动提交 · ${targetText}`
			: backgrounded
				? `已转入后台 · ${targetText}`
				: targetText;
	const icon =
		status === "done"
			? backgrounded
				? "status.pending"
				: ((mixedEdit ? undefined : operation) ?? "status.success")
			: status === "error"
				? "status.error"
				: status === "running"
					? undefined
					: "status.pending";
	const live = isLiveTool(status);
	const took =
		startedAt !== undefined && settledAt !== undefined
			? formatDuration(Math.max(0, settledAt - startedAt))
			: undefined;
	return {
		at: settledAt ?? calledAt,
		startedAt: startedAt !== undefined && settledAt !== undefined && startedAt <= settledAt ? startedAt : undefined,
		row: {
			tag: "tool",
			text: cleanLine(text),
			tone:
				status === "error"
					? "error"
					: status === "cancelled" || autoSubmitted
						? "warning"
						: live
							? "accent"
							: "muted",
			detailTone: live ? "text" : "dim",
			icon,
			iconRunning: status === "running",
			tool: {
				name: cleanLine(name),
				clock: activityClock(calledAt),
				file: source
					? { path: cleanLine(source), move: destination && cleanLine(destination), suffix: cleanLine(suffix) }
					: undefined,
				took,
				startedAt: status === "running" ? startedAt : undefined,
			},
		},
	};
}

type CompactTranscript = {
	readonly messages: readonly AgentMessage[];
	readonly liveTranscriptStart?: SessionContext["liveTranscriptStart"];
};

/** Only display facts; the session remains the owner of the full tool state. */
export interface CompactDockContext {
	readonly displayMode: string;
	readonly focusedAgentId?: string;
	readonly collabGuest: InteractiveModeContext["collabGuest"];
	readonly eventController: Pick<InteractiveModeContext["eventController"], "mainRunActive">;
	transcriptContext(): CompactTranscript;
	readonly viewSession: InteractiveModeContext["viewSession"];
	readonly shell: InteractiveModeContext["shell"];
	readonly composer: InteractiveModeContext["composer"];
	readonly proseOnlyThinking: boolean;
	readonly hud: InteractiveModeContext["hud"];
	readonly statusLine: SessionStatusLine;
	readonly session: InteractiveModeContext["session"];
	readonly working: InteractiveModeContext["working"];
	readonly interruptFromPointer: InteractiveModeContext["interruptFromPointer"];
	readonly keybindings: InteractiveModeContext["keybindings"];
	readonly hyperlinks: () => boolean;
	readonly transcriptEntry: InteractiveModeContext["transcriptEntry"];
	readonly setTodoExpanded: InteractiveModeContext["setTodoExpanded"];
}

function fitThinkingLine(text: string, width: number): string {
	if (!text || width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const sentence = text.match(/^.*(?:[。！？]|[.!?]\s+)\s*(\S.*[。！？.!?])$/u)?.[1];
	if (sentence && visibleWidth(sentence) <= width) return sentence;
	// Prefer whole words around the cut; scripts without spaces keep the cell-based fallback.
	const gap = " … ";
	const cells = width - visibleWidth(gap);
	if (!text.includes(" ") || cells < 2) return truncateMiddle(text, width);
	const half = Math.floor(cells / 2);
	const head = truncate(text, half, "");
	const tail = truncateStart(text, cells - half, "");
	const left = /\w/.test(text.charAt(head.length)) ? head.replace(/\w+$/, "") : head;
	const right = /\w/.test(text.charAt(text.length - tail.length - 1)) ? tail.replace(/^\w+/, "") : tail;
	return left.trim() && right.trim() ? left.trimEnd() + gap + right.trimStart() : truncateMiddle(text, width);
}

function withKey(text: string, key: string, width: number): string {
	const room = width - visibleWidth(key) - 1;
	return room > 0 ? `${truncateToWidth(text, room)} ${key}` : key;
}

function pageFor(key: string, current: number, last: number): number | undefined {
	switch (key) {
		case "home":
			return 0;
		case "end":
			return last;
		case "pageUp":
			return Math.max(0, Math.min(current, last) - 1);
		case "pageDown":
			return Math.min(last, current + 1);
	}
}

function outcomeOf(last: AssistantMessage | undefined): string | undefined {
	if (!last) return undefined;
	if (last.stopReason === "error") return `失败：${cleanLine(last.errorMessage ?? "未知错误")}`;
	if (last.stopReason === "aborted") return "已中断";
	if (last.stopReason === "length") return "回答不完整：达到输出上限";
	return undefined;
}

function waitedJobs(details: unknown): readonly JobSnapshot[] | undefined {
	if (!isRecord(details) || details.op !== "wait" || !Array.isArray(details.jobs)) return undefined;
	return (details as Partial<CoordinationDetails>).jobs;
}

function secondsLabel(seconds: number): string {
	return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

function elapsedLabel(start: number, now: number): string {
	return secondsLabel(Math.max(0, Math.floor((now - start) / 1000)));
}

function jobState(status: AsyncJobSnapshotItem["status"]): JobState {
	switch (status) {
		case "running":
			return "running";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
	}
}

function nextModelStage(stage: ModelStage | null, event: AgentSessionEvent): ModelStage | null {
	switch (event.type) {
		case "turn_start":
			return "waiting";
		case "message_start":
			return event.message.role === "assistant" ? "waiting" : stage;
		case "message_end":
			return event.message.role === "assistant" ? null : stage;
		case "agent_end":
		case "agent_pause":
		case "turn_end":
		case "tool_execution_start":
			return null;
		case "message_update":
			if (event.message.role !== "assistant") return stage;
			if (!event.assistantMessageEvent) return stage;
			switch (event.assistantMessageEvent.type) {
				case "start":
				case "thinking_end":
				case "text_end":
				case "toolcall_end":
					return "waiting";
				case "thinking_start":
				case "thinking_delta":
					return "thinking";
				case "text_start":
				case "text_delta":
					return "replying";
				case "toolcall_start":
				case "toolcall_delta":
					return "tool-arguments";
				case "error":
				case "done":
					return null;
				default:
					return stage;
			}
		default:
			return stage;
	}
}

function streamedArgs(block: ToolCall): unknown {
	const partial = getStreamingPartialJson(block);
	return partial === undefined
		? block.arguments
		: decodeStreamedToolArgs(partial, { rawInput: block.customWireName !== undefined });
}

/** Newest displayable thought of the thinking block, unfitted; empty for placeholder-only content. */
function compactThinkingLine(source: string, proseOnly: boolean): string {
	const formatted = formatThinkingForDisplay(source, proseOnly);
	if (!hasDisplayableThinking(source, formatted)) return "";
	const lines = formatted.split("\n");
	const parts: string[] = [];
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = cleanLine(lines[index]!).trim();
		if (!line || /^[.…\s]+$/.test(line) || (proseOnly && /^(?:`{1,2}|~{1,2})$/.test(line))) {
			if (parts.length) break;
			continue;
		}
		// A newline inside an unfinished sentence is a soft break, not a new summary.
		if (parts.length && /[。！？.!?]["'”’）)]*$/u.test(line)) break;
		parts.push(line);
	}
	return parts
		.reverse()
		.join("\n")
		.replace(/(?<=\p{Script=Han})\n(?=[\p{Script=Han}，。！？])/gu, "")
		.replaceAll("\n", " ");
}

function replyRows(rows: number): number {
	if (rows >= 40) return 12;
	if (rows >= 30) return 10;
	if (rows >= 24) return 8;
	if (rows >= 18) return 5;
	return rows >= 12 ? 3 : 0;
}

interface CompletedTurn {
	calls: number;
	duration: string;
}

function turnTail(messages: readonly AgentMessage[], start = 0): number {
	let end = messages.length - 1;
	while (end >= start) {
		const message = messages[end];
		if (message?.role !== "custom") break;
		if (message.customType !== TAN_RESULT_MESSAGE_TYPE && message.customType !== BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE)
			break;
		end--;
	}
	return end;
}

function completedTurn(
	messages: readonly AgentMessage[],
	worker: boolean,
	start = 0,
	last?: AgentMessage,
): CompletedTurn | undefined {
	const end = turnTail(messages, start);
	const reply = last ?? (end >= start ? messages[end] : undefined);
	if (reply?.role !== "assistant" || reply.stopReason !== "stop" || !readingAnswer(reply)) return undefined;
	let calls = 0;
	let duration = "";
	for (let i = end; i >= start; i--) {
		const message = messages[i]!;
		const prompt = compactTurnPrompt(message, worker);
		if (prompt) {
			const startedAt = TurnUsageTally.promptTime(prompt);
			if (startedAt !== undefined && startedAt > 0) {
				const elapsed = turnElapsedMs(startedAt, reply);
				if (elapsed !== undefined) duration = ` · ${formatDuration(elapsed)}`;
			}
			break;
		}
		if (message.role === "toolResult") calls++;
	}
	return { calls, duration };
}

function readingAnswer(message: AgentMessage | null | undefined): boolean {
	if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted")
		return false;
	const block = message.content.at(-1);
	if (block?.type !== "text" || !block.text) return false;
	const phase = parseTextSignature(block.textSignature)?.phase;
	return phase === undefined || phase === "final_answer";
}

/** Owns the live six-row activity block without changing session or transcript facts. */
export class CompactDock {
	readonly #active = signal(false);
	readonly #reading = signal(false);
	readonly #historyPage = signal<number | undefined>(undefined);
	#lastPage = 0;
	#completed?: CompletedTurn;
	readonly #diff: CompactFileDiff;
	readonly #calls = new Map<string, TrackedCall>();
	readonly #jobs = new Map<string, JobGroup>();
	#jobActivityStart: number | undefined;
	#frozenTools: readonly CompactToolRow[] = [];
	readonly #toolRowsEpoch = signal(0);
	readonly #browsing = computed(() => this.#historyPage() !== undefined);
	readonly #toolRows = computed(() => {
		this.#toolRowsEpoch();
		return this.#recentTools(this.#browsing());
	});
	#stage: ModelStage | null = null;
	#stageStart = 0;
	#generating?: { index: number; id: string };
	#previousWait?: { ids: Set<string>; elapsed: number };
	#asyncWait?: { label: string; start: number };
	#started = false;
	#summary = "";
	readonly #thinkingLines = new WeakMap<ThinkingContent, { source: string; proseOnly: boolean; line: string }>();
	#outcome?: string;
	#groupSeq = 0;
	#ompTimer?: NodeJS.Timeout;
	#jobManager?: AsyncJobManagerApi;
	#unsubscribeJobs?: () => void;
	readonly invalidate: () => void;

	constructor(
		private readonly ctx: CompactDockContext,
		private readonly asyncWaitLabel: Accessor<string | undefined> = () => undefined,
		private readonly trailer: Accessor<string | undefined> = () => undefined,
		private readonly prompt: Accessor<string | undefined> = () => undefined,
	) {
		const invalidate = () => this.invalidate();
		// Measure bottom-up. No slot reads the height of itself or anything above it.
		const todo = ctx.hud.todo;
		todo.compactDisplay = this.#active;
		todo.rowBudget = computed(() => {
			const compact = this.#active();
			const { rows } = ctx.shell.size();
			if (todo.expanded() && !ctx.shell.native()) {
				return Math.max(0, rows - (ctx.shell.rowsBelow("todo") ?? 0));
			}
			if (!compact) return Infinity;
			const view = todo.window();
			if (view && view.closed === view.total && this.#reading()) return 0;
			const below = ctx.shell.rowsBelow(todo.compact() ? "status" : "todo") ?? 0;
			const room = rows - below - (this.#diff.expanded() ? 0 : replyRows(rows));
			if (room < 1) return 0;
			if (rows < 24) return 1;
			return room;
		});
		const terminalDiffRows = computed(() => {
			const { rows } = ctx.shell.size();
			return Math.max(0, rows - (ctx.shell.rowsBelow("compactDiff") ?? rows));
		});
		this.#diff = new CompactFileDiff(
			ctx,
			expanded => {
				const available = terminalDiffRows();
				if (expanded || ctx.statusLine.activityState().awaiting) return available;
				const { rows } = ctx.shell.size();
				const room = Math.max(0, available - replyRows(rows));
				return rows < 18 || this.#reading() ? Math.min(1, room) : room;
			},
			() => {
				const view = ctx.viewSession;
				return isLocalAgentSession(view) ? view.sessionManager.branchNavigationRevision : null;
			},
			invalidate,
			() => {
				const key = ctx.keybindings.keysFor("app.tools.expand")[0];
				return key ? keyLabel(currentTheme(), key) : "";
			},
		);
		const repaint = mountCompactDock(
			ctx.shell.dock,
			this.#active,
			() => ctx.shell.size().columns,
			width => this.render(width),
			width => this.#diff.render(width),
			() => ctx.interruptFromPointer(),
			() => {
				const agent = ctx.focusedAgentId;
				const marker = agent ? ` · 子代理 ${truncateToWidth(cleanLine(agent), TRUNCATE_LENGTHS.SHORT)}` : "";
				if (this.#historyPage() !== undefined)
					return `工具 ${Math.min(this.#historyPage()!, this.#lastPage) + 1}/${this.#lastPage + 1} · PgUp/PgDn · Esc${marker}`;
				const trailer = this.trailer();
				if (trailer) return trailer + marker;
				const key = ctx.keybindings.keysFor("app.tools.activity")[0];
				const tools = key && this.#toolRows().hasHistory ? ` · ${keyLabel(currentTheme(), key)} 工具记录` : "";
				return `紧凑${marker}${tools}`;
			},
		);
		this.invalidate = repaint;
		this.#syncJobs();
	}

	setActive(active: boolean): void {
		if (this.#active.peek() === active) return;
		this.#active.set(active);
		if (!active) this.#historyPage.set(undefined);
		if (active) {
			this.#syncJobs();
			this.restore();
		} else {
			this.#diff.close();
			this.#stopOmpTimer();
		}
	}

	noteDiffArrival(event: AgentSessionEvent): void {
		this.#diff.noteResultArrival(event);
	}

	observe(event: CompactDockEvent): void {
		const worker = this.ctx.focusedAgentId !== undefined;
		const previousStage = this.#stage;
		this.#stage = nextModelStage(previousStage, event);
		if (event.type === "agent_end" && !this.#viewRunActive()) {
			const last = event.messages.at(-1);
			this.#completed =
				!event.stoppedWaiting && last?.role === "assistant"
					? completedTurn(
							event.messages.some(message => compactTurnPrompt(message, worker))
								? event.messages
								: this.ctx.viewSession.agent.state.messages,
							worker,
							0,
							last,
						)
					: undefined;
			if (event.stoppedWaiting) this.#reading.set(false);
		} else if (
			event.type === "agent_start" ||
			event.type === "turn_start" ||
			(event.type === "message_start" && compactTurnPrompt(event.message, worker)) ||
			event.type === "tool_execution_start"
		) {
			this.#completed = undefined;
			this.#reading.set(false);
			if (event.type === "agent_start" || event.type === "message_start") this.#historyPage.set(undefined);
		}
		if (
			(event.type === "message_update" || event.type === "message_end" || event.type === "message_start") &&
			event.message.role === "assistant"
		) {
			this.#reading.set(readingAnswer(event.message));
		}
		this.#trackCalls(event);
		if (this.#stage !== previousStage || event.type === "turn_start" || event.type === "agent_start") {
			this.#stageStart = Date.now();
			this.#generating = undefined;
		}
		if (this.#stage === "tool-arguments" && event.type === "message_update" && event.message.role === "assistant") {
			const index = event.assistantMessageEvent?.contentIndex;
			const block = index === undefined ? undefined : event.message.content[index];
			if (index !== undefined && block?.type === "toolCall") {
				// A provider can assign the id after streaming starts. The block's index is stable.
				if (this.#generating?.index !== index) {
					this.#generating = { index, id: block.id };
					this.#stageStart = Date.now();
				} else if (this.#generating.id !== block.id) {
					const oldId = this.#generating.id;
					if (
						!this.#calls.get(oldId)?.started &&
						!event.message.content.some(part => part.type === "toolCall" && part.id === oldId)
					) {
						this.#calls.delete(oldId);
					}
					this.#generating.id = block.id;
				}
			}
		}
		this.#trackThinking(event);
		// Diffs stay current for a switch into compact mid-turn.
		this.#diff.observe(event);
		this.invalidate();
	}

	restore(replay?: CompactTranscript, reset?: RenderInitialMessagesOptions["resetCompactActivity"]): void {
		// A committed branch or session change also retires activity held while compact is hidden.
		if (reset) this.resetActivity(reset === "branch");
		if (!this.#active.peek() || this.ctx.shell.transcript.staged) return;
		this.#syncJobs();
		this.#seedPendingCalls();
		const state = this.ctx.viewSession.agent.state;
		const transcript = replay ?? this.ctx.transcriptContext();
		const { liveTranscriptStart } = transcript;
		// A display switch can reach live work before the transcript has recorded it.
		// Explicit replays and reset boundaries are authoritative even when empty.
		const messages =
			!replay && liveTranscriptStart === undefined && transcript.messages.length === 0
				? state.messages
				: transcript.messages;
		const start = liveTranscriptStart ?? 0;
		this.#diff.restore(messages, start);
		const end = turnTail(messages, start);
		const last = end >= start ? messages[end] : undefined;
		const runActive = this.#viewRunActive();
		if (this.#outcome === undefined && !runActive) {
			// Model history drops failed and aborted turns. Their transcript may end in paired tool results.
			for (let i = end; i >= start; i--) {
				const message = messages[i];
				if (message?.role === "toolResult") continue;
				if (message?.role === "custom" && message.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) continue;
				if (message?.role === "assistant") this.#outcome = outcomeOf(message);
				break;
			}
			if (!this.#outcome && this.ctx.viewSession.hasAbortedToolCallTail) this.#outcome = "已中断";
		}
		this.#reading.set(!this.#outcome && readingAnswer(state.streamMessage ?? last));
		this.#completed =
			!state.streamMessage && !runActive && !this.#outcome
				? completedTurn(messages, this.ctx.focusedAgentId !== undefined, start)
				: undefined;
		// A guest can join after the host started but before its first message was persisted.
		if (last || runActive) this.#started = true;
		if (replay || !this.#summary) {
			const summary = this.#latestThinking(messages, start, state.streamMessage);
			if (summary || liveTranscriptStart !== undefined) this.#summary = summary;
		}
		this.#toolRowsEpoch.set(this.#toolRowsEpoch.peek() + 1);
		this.invalidate();
	}

	resetActivity(preserveBranchTools = false): void {
		this.#calls.clear();
		this.#generating = undefined;
		this.#previousWait = undefined;
		this.#asyncWait = undefined;
		this.#stage = null;
		this.#started = false;
		this.#completed = undefined;
		this.#historyPage.set(undefined);
		this.#reading.set(false);
		this.#summary = "";
		this.#outcome = undefined;
		this.#frozenTools = preserveBranchTools
			? this.#frozenToolsOnBranch(new Map(this.#frozenTools.map(row => [row.id, row])))
			: [];
		this.#toolRowsEpoch.set(this.#toolRowsEpoch.peek() + 1);
		this.#jobs.clear();
		// Keep cancelled jobs inspectable without restoring their rows after /clear.
		const boundary = this.ctx.viewSession.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "reset_boundary");
		this.#jobActivityStart = boundary && Date.parse(boundary.timestamp);
		this.#groupSeq = 0;
		this.#stopOmpTimer();
	}

	clear(): void {
		this.resetActivity();
		this.#unsubscribeJobs?.();
		this.#unsubscribeJobs = undefined;
		this.#jobManager = undefined;
		this.#diff.clear();
		this.#syncJobs();
		this.invalidate();
	}

	handleKey(key: string): boolean {
		const compact = this.#active.peek();
		const { shell, composer, hud, keybindings } = this.ctx;
		const todo = hud.todo;
		if (!compact && !todo.expanded()) return false;
		if (shell.focused() !== composer.field || composer.completing() || this.ctx.statusLine.activityState().awaiting)
			return false;
		const history = this.#historyPage.peek();
		if (
			compact &&
			keybindings.matchesId(key, "app.tools.activity") &&
			this.#activityRowLimit(shell.size().columns) > 0
		) {
			this.#historyPage.set(history === undefined ? 0 : undefined);
			return true;
		}
		if (key === "up" || key === "down") return false;
		if (history !== undefined && this.#activityRowLimit(shell.size().columns) > 0) {
			if (key === "escape") this.#historyPage.set(undefined);
			else {
				const next = pageFor(key, history, this.#lastPage);
				if (next === undefined) return false;
				this.#historyPage.set(next);
			}
			return true;
		}
		const budget = todo.expanded() && !todo.compact() && todo.window() ? todo.rowBudget!() : 0;
		if (budget >= 1 && Number.isFinite(budget)) {
			if (key === "escape") {
				this.ctx.setTodoExpanded(false);
				return true;
			}
			if (todo.lastPage > 0) {
				const next = pageFor(key, todo.page.peek(), todo.lastPage);
				if (next !== undefined) {
					todo.page.set(next);
					return true;
				}
			}
		}
		return compact && this.#diff.handleKey(key);
	}

	toggleDetails(): boolean {
		if (!this.#active.peek()) return false;
		this.#historyPage.set(undefined);
		return this.#diff.toggle();
	}

	#syncJobs(): void {
		const manager = this.ctx.session.asyncJobManager;
		if (manager === this.#jobManager) return;
		this.#unsubscribeJobs?.();
		this.#jobManager = manager;
		this.#unsubscribeJobs = manager?.onJobsChanged(() => {
			this.#toolRowsEpoch.set(this.#toolRowsEpoch.peek() + 1);
			this.invalidate();
		});
	}

	#latestThinking(messages: readonly AgentMessage[], start: number, stream: AgentMessage | null): string {
		const live = stream?.role === "assistant" ? this.#thinkingLine(stream) : "";
		if (live) return live;
		for (let index = messages.length - 1; index >= start; index--) {
			const message = messages[index]!;
			if (message.role !== "assistant") continue;
			const line = this.#thinkingLine(message);
			if (line) return line;
		}
		return "";
	}

	#trackThinking(event: AgentSessionEvent): void {
		if (event.type !== "message_update" && event.type !== "message_end") return;
		if (event.message.role !== "assistant") return;
		const line = this.#thinkingLine(event.message);
		if (line) this.#summary = line;
	}

	#thinkingLine(message: AssistantMessage): string {
		const proseOnly = this.ctx.proseOnlyThinking;
		for (let index = message.content.length - 1; index >= 0; index--) {
			const block = message.content[index]!;
			if (block.type !== "thinking" || !block.thinking) continue;
			const source = block.thinking;
			const cached = this.#thinkingLines.get(block);
			if (cached?.source === source && cached.proseOnly === proseOnly) {
				if (cached.line) return cached.line;
				continue;
			}
			const line = compactThinkingLine(source, proseOnly);
			this.#thinkingLines.set(block, { source, proseOnly, line });
			if (line) return line;
		}
		return "";
	}

	#trackCalls(event: CompactDockEvent): void {
		switch (event.type) {
			case "agent_start":
				this.#previousWait = undefined;
				for (const call of this.#calls.values()) if (!call.background) this.#calls.delete(call.id);
				this.#seedPendingCalls();
				this.#stage = event.resumedToolCallIds?.length ? null : "waiting";
				this.#started = true;
				this.#outcome = undefined;
				return;
			case "turn_start":
				for (const call of this.#calls.values()) if (!call.background) this.#calls.delete(call.id);
				this.#started = true;
				this.#outcome = undefined;
				return;
			case "message_start":
				if (
					event.message.role === "user" &&
					event.message.attribution !== "agent" &&
					event.message.synthetic !== true
				) {
					this.#previousWait = undefined;
					this.#started = true;
					this.#outcome = undefined;
				}
				return;
			case "agent_end":
				// A superseded end owns no teardown; the viewed live run keeps its rows.
				if (this.#viewRunActive()) return;
				if (event.stoppedWaiting) this.#outcome = "已中断";
				else if (this.#outcome !== "已取消重试") {
					this.#outcome =
						outcomeOf(event.messages.findLast(message => message.role === "assistant")) ??
						(this.ctx.viewSession.hasAbortedToolCallTail ? "已中断" : this.#outcome);
				}
				this.#calls.clear();
				this.#stage = null;
				return;
			case "auto_compaction_start":
			case "manual_compaction_start":
			case "auto_retry_start":
				this.#started = true;
				this.#outcome = undefined;
				return;
			case "auto_compaction_end":
			case "manual_compaction_end": {
				const requiresResult =
					event.type === "manual_compaction_end" ||
					event.action === "context-full" ||
					event.action === "remote" ||
					event.action === "smolscan" ||
					event.action === "snapcompact";
				this.#outcome = undefined;
				if (event.aborted) this.#outcome = "已取消压缩";
				else if (!event.skipped && !event.result && (event.errorMessage || requiresResult)) {
					this.#outcome = `失败：${cleanLine(event.errorMessage ?? "上下文压缩")}`;
				}
				return;
			}
			case "auto_retry_end":
				this.#outcome = event.success
					? undefined
					: event.finalError === "Retry cancelled"
						? "已取消重试"
						: `失败：${cleanLine(event.finalError ?? "重试")}`;
				return;
			case "tool_execution_start": {
				const previous = this.#previousWait;
				const wait = event.toolName === "wait";
				if (!wait) this.#previousWait = undefined;
				this.#calls.set(event.toolCallId, {
					id: event.toolCallId,
					name: event.toolName,
					args: event.args,
					intent: event.intent ?? this.#calls.get(event.toolCallId)?.intent,
					started: true,
					waitStartedAt: wait ? Date.now() : undefined,
					waitOffset: wait && previous?.ids.size === 0 ? previous.elapsed : undefined,
				});
				return;
			}
			case "tool_execution_update": {
				const call = this.#calls.get(event.toolCallId);
				if (!call) return;
				call.name = event.toolName;
				if (event.args != null && (!isRecord(event.args) || Object.keys(event.args).length > 0))
					call.args = event.args;
				const details = isRecord(event.partialResult?.details) ? event.partialResult.details : undefined;
				if (call.name === "wait" && details?.op === "wait") {
					const jobs = waitedJobs(details);
					const previous = this.#previousWait;
					if (previous && jobs && call.waitStartedAt !== undefined) {
						call.waitOffset =
							jobs.length === previous.ids.size && jobs.every(job => previous.ids.has(job.id))
								? previous.elapsed
								: 0;
						this.#previousWait = undefined;
					}
					call.waitingFor = jobs;
					call.replyFrom = (details as Partial<CoordinationDetails>).replyFrom;
				}
				if (isSettledJobFrame(details)) {
					if (call.background) this.#calls.delete(event.toolCallId);
					else call.started = true;
				}
				return;
			}
			case "tool_execution_end": {
				const call = this.#calls.get(event.toolCallId);
				if (!call) return;
				const details = isRecord(event.result?.details) ? event.result.details : undefined;
				if (call.name === "wait") {
					const jobs = waitedJobs(details);
					this.#previousWait =
						!event.isError &&
						call.waitStartedAt !== undefined &&
						isOpenWaitDetails(details) &&
						!details?.hasNewOutput &&
						!details?.interrupted
							? {
									ids: new Set((jobs?.length ? jobs : call.waitingFor)?.map(job => job.id)),
									elapsed: Date.now() - call.waitStartedAt + (call.waitOffset ?? 0),
								}
							: undefined;
				}
				const job = isRecord(details?.async) ? details.async : undefined;
				if (!event.isError && details?.cancelled !== true && job?.state === "running") {
					call.name = event.toolName;
					call.started = true;
					call.background = true;
					return;
				}
				this.#calls.delete(event.toolCallId);
				return;
			}
			case "message_end":
			case "message_update": {
				if (event.message.role !== "assistant") return;
				if (
					this.#calls.size > 0 &&
					(event.type === "message_end" ||
						event.assistantMessageEvent?.type === "toolcall_end" ||
						event.assistantMessageEvent?.type === "start")
				) {
					const ids = new Set<string>();
					for (const block of event.message.content) if (block.type === "toolCall") ids.add(block.id);
					for (const call of this.#calls.values()) {
						if (!call.started && !ids.has(call.id)) this.#calls.delete(call.id);
					}
				}
				if (event.type === "message_end") return;
				for (const block of event.message.content) {
					if (block.type !== "toolCall" || !block.name) continue;
					const call = this.#calls.get(block.id);
					if (call) {
						call.name = block.name;
						call.args = streamedArgs(block);
					} else {
						this.#calls.set(block.id, {
							id: block.id,
							name: block.name,
							args: streamedArgs(block),
							intent: block.intent,
							started: false,
						});
					}
				}
				return;
			}
			default:
				return;
		}
	}

	/** Recover dispatched calls after a display or focus switch. */
	#seedPendingCalls(): void {
		const state = this.ctx.viewSession.agent.state;
		if (state.pendingToolCalls.size === 0) return;
		const updates = this.ctx.viewSession.activeToolExecutionUpdates();
		const messages = state.streamMessage ? [...state.messages, state.streamMessage] : state.messages;
		for (const id of state.pendingToolCalls) {
			if (this.#calls.has(id)) continue;
			let block: ToolCall | undefined;
			for (let index = messages.length - 1; index >= 0 && !block; index--) {
				const message = messages[index];
				if (message?.role !== "assistant") continue;
				block = message.content.find((item): item is ToolCall => item.type === "toolCall" && item.id === id);
			}
			const update = updates.find(item => item.toolCallId === id);
			const name = block?.name ?? update?.toolName;
			if (!name) continue;
			this.#calls.set(id, {
				id,
				name,
				args: block ? streamedArgs(block) : update?.args,
				intent: block?.intent,
				started: true,
				waitingFor: name === "wait" ? waitedJobs(update?.partialResult.details) : undefined,
				replyFrom:
					name === "wait"
						? (update?.partialResult.details as CoordinationDetails | undefined)?.replyFrom
						: undefined,
			});
		}
	}

	#activityRowLimit(width: number): number {
		// The border and padding together need five columns.
		if (width <= 5 || this.ctx.displayMode !== "compact") return 0;
		const { shell } = this.ctx;
		const height = shell.size().rows;
		const cap = height >= 24 ? 6 : height >= 18 ? 4 : height >= 12 ? 3 : 2;
		const below = shell.rowsBelow("compact");
		if (below === undefined) return 6;
		const fixed = below + (shell.rowsBelow("status", "compact") ?? 0);
		return Math.min(cap, height - fixed - replyRows(height) - 2);
	}

	/** The rows this block paints at `width`: summary, OMP action, then up to four content rows. */
	render(width: number): readonly CompactRow[] {
		const limit = this.#activityRowLimit(width);
		if (limit < 1) return [];
		const contentWidth = width - 5;
		// The row painter prepends pad + status glyph + the block's widest tag and then
		// truncates the whole row to the frame's inner width: budget the text below that
		// lead so `truncate(cx.width)` never eats it (the `+N (/jobs)` marker included).
		const textWidth = Math.max(1, contentWidth - rowLead(width));
		const activity = this.ctx.statusLine.activityState();
		const prompt = this.prompt() ?? (activity.awaiting ? "等待你回答" : undefined);
		const rows: CompactRow[] = [];
		const history = this.#historyPage();
		if (history !== undefined) {
			const { history: tools } = this.#toolRows();
			const size = Math.min(limit, 4);
			this.#lastPage = Math.max(0, Math.ceil(tools.length / size) - 1);
			const start = Math.min(history, this.#lastPage) * size;
			return tools.length
				? tools.slice(start, start + size)
				: [{ tag: "omp", text: "暂无工具记录 · Esc", tone: "muted", detailTone: "text" }];
		}
		const maintenance = this.#maintenance();
		const completed =
			this.#completed &&
			!maintenance &&
			!this.#outcome &&
			!prompt &&
			!this.#viewRunActive() &&
			!this.#calls.size &&
			!this.ctx.viewSession.getAsyncJobSnapshot({ recentLimit: 0 })?.running.length &&
			!this.#toolRows().live.length &&
			this.#completed;
		const currentJobs = this.#currentJobs();
		const short = this.ctx.shell.size().rows < 18;
		const currentRows = currentJobs.length + this.#toolRows().live.length;
		// Short terminals show current work instead of the thinking summary; taller
		// ones keep the summary visible while work rows use the remaining slots.
		const summary =
			!completed && limit >= 3 && (!short || Math.min(4, currentRows) <= limit - 2)
				? fitThinkingLine(this.#summary, textWidth)
				: "";
		if (summary) {
			rows.push({
				tag: "think",
				text: summary,
				tone: "muted",
				detailTone: "text",
				animated: activity.running && !prompt,
			});
		}
		if (!completed && !this.#started && !maintenance && !prompt) return rows;
		const slots = Math.min(completed ? Math.min(1, completed.calls) : 4, limit - rows.length - 1);
		const content = slots > 0 ? this.#contentRows(textWidth, contentWidth, slots, currentJobs) : [];
		const wait = this.asyncWaitLabel();
		if (wait !== this.#asyncWait?.label) this.#asyncWait = wait ? { label: wait, start: Date.now() } : undefined;
		const timedAction =
			!prompt &&
			(maintenance?.variant !== undefined ||
				!!wait ||
				this.#stage === "waiting" ||
				this.#stage === "tool-arguments" ||
				this.#currentCall()?.call.name === "wait");
		this.#syncOmpTimer(
			!completed &&
				(timedAction ||
					currentJobs.some(
						(job, index) =>
							index < slots && job.state === "running" && (job.role === "wait" || job.deadlineAt !== undefined),
					)),
		);
		if (completed) {
			const { calls, duration } = completed;
			const label = calls ? `已完成 · ${calls} 次调用` : "已完成";
			const short = calls ? `已完成 ×${calls}` : "已完成";
			const text =
				visibleWidth(label + duration) <= textWidth
					? label + duration
					: visibleWidth(short + duration) <= textWidth
						? short + duration
						: label;
			rows.push({ tag: "omp", text, tone: "success", detailTone: "dim" });
		} else if (prompt) {
			rows.push(
				fitRow(
					{ tag: "omp", text: cleanLine(prompt), tone: "warning", detailTone: "text", animated: false },
					textWidth,
				),
			);
		} else {
			const tight = !!maintenance?.interruptKey && textWidth < 8;
			const room = tight ? contentWidth - 4 : textWidth;
			rows.push({ ...fitRow(this.#ompRow(activity, maintenance, room, content), room), tight });
		}
		return [...rows, ...content];
	}

	#ompRow(
		activity: { running: boolean; awaiting: boolean },
		maintenance: WorkingSpec | undefined,
		width: number,
		content: readonly CompactRow[],
	): CompactRow {
		if (maintenance) {
			const now = Date.now();
			const { variant, interruptKey } = maintenance;
			let text: string;
			let countdown = "";
			if (variant?.kind === "retry") {
				const seconds = Math.ceil((variant.delayMs - (now - maintenance.startedAt)) / 1000);
				countdown = seconds > 0 ? `${seconds} 秒后重试` : "正在重试";
				text = `${countdown} (${variant.attempt}${variant.max ? `/${variant.max}` : ""})`;
				if (variant.resetAt !== undefined && variant.resetAt > now) {
					text += ` · 额度 ${secondsLabel(Math.ceil((variant.resetAt - now) / 1000))} 后重置`;
				} else if (variant.reason) {
					const timeout = AIError.is(AIError.classify(variant.reason), AIError.Flag.Timeout);
					text += ` · ${timeout ? "响应超时" : cleanLine(variant.reason)}`;
				}
			} else {
				text =
					variant?.kind === "compaction"
						? `正在压缩上下文 · ${elapsedLabel(maintenance.startedAt, now)}`
						: cleanLine(workingLabel(maintenance, now));
			}
			if (interruptKey) {
				const key = interruptKey === "escape" ? "Esc" : keyLabel(currentTheme(), interruptKey);
				const hint = `${key} 取消`;
				text = withKey(text, visibleWidth(`${countdown}… ${hint}`) <= width ? hint : key, width);
			}
			return {
				tag: "omp",
				text,
				tone: maintenance.variant?.kind === "retry" ? "warning" : "accent",
				detailTone: "muted",
				animated: activity.running,
				...(isWorkingStoppable(maintenance) ? { action: "interrupt" as const } : {}),
			};
		}
		const wait = this.#asyncWait;
		if (wait) {
			const now = Date.now();
			return {
				tag: "omp",
				text:
					cleanLine(wait.label) + (now - wait.start >= 1000 ? ` · 已等待 ${elapsedLabel(wait.start, now)}` : ""),
				tone: "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		const current = this.#currentCall();
		if (current) {
			const { call, running } = current;
			if (call.name === "wait" && call.started) {
				const jobs = call.waitingFor;
				const who = jobs?.length
					? `${jobs.length} 个${jobs.every(job => job.type === "task") ? "子代理" : "后台任务"}`
					: call.replyFrom?.length
						? `${call.replyFrom.length} 个代理的消息`
						: "后台消息";
				const elapsed =
					call.waitStartedAt === undefined
						? ""
						: ` · 已等待 ${elapsedLabel(call.waitStartedAt - (call.waitOffset ?? 0), Date.now())}`;
				return {
					tag: "omp",
					text: `等待 ${who}${elapsed}`,
					tone: "muted",
					detailTone: "text",
					animated: activity.running,
				};
			}
			if (!call.started && this.#stage === "tool-arguments") {
				const action =
					call.name === "edit" || call.name === "write" ? "正在生成编辑内容" : MODEL_WORDS["tool-arguments"];
				return {
					tag: "omp",
					text: `${action} · ${cleanLine(call.name)} · ${elapsedLabel(this.#stageStart, Date.now())}`,
					tone: "muted",
					detailTone: "text",
					animated: activity.running,
				};
			}
			const file = compactFileSummary(call.name, call.args);
			const category = call.started ? (file?.category ?? (call.name === "bash" ? "exec" : "call")) : "prepare";
			// A higher-priority job may have displaced this exact call. Never hide its only description.
			if (this.#toolRows().live.some(item => item.id === call.id && content.includes(item.row))) {
				const stage =
					ACTION_WORDS[category] +
					(category === "call" || category === "prepare" ? "工具" : category === "exec" ? "命令" : "文件");
				return {
					tag: "omp",
					text: running > 1 ? stage + " · " + running + " 个工具并行" : stage,
					tone: "muted",
					detailTone: "text",
					animated: activity.running,
				};
			}
			const extra = running > 1 ? " +" + (running - 1) : "";
			const lead = `${ACTION_WORDS[category]} · ${call.name}`;
			const target = file
				? truncateStart(
						compactDisplayPath(this.ctx.viewSession.sessionManager.getCwd(), file.path),
						width - visibleWidth(lead + extra) - 3,
					)
				: compactActionTarget(call.name, call.args, call.intent);
			const text = target ? `${lead} · ${target}` : lead;
			return {
				tag: "omp",
				text: cleanLine(`${text}${extra}`),
				tone: call.started && category === "call" ? "accent" : "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		if (this.#stage) {
			const now = Date.now();
			const timed =
				(this.#stage === "waiting" || this.#stage === "tool-arguments") && now - this.#stageStart >= 1000;
			return {
				tag: "omp",
				text: MODEL_WORDS[this.#stage] + (timed ? ` · ${elapsedLabel(this.#stageStart, now)}` : ""),
				tone: "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		if (this.#outcome) {
			return {
				tag: "omp",
				text: this.#outcomeText(width),
				tone: this.#outcome.startsWith("失败：") ? "error" : "warning",
				detailTone: "text",
				animated: false,
			};
		}
		if (this.#viewRunActive()) {
			return {
				tag: "omp",
				text: MODEL_WORDS.waiting,
				tone: "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		return {
			tag: "omp",
			text: "等待输入",
			tone: "muted",
			detailTone: "dim",
			animated: false,
		};
	}

	#outcomeText(width: number): string {
		const text = this.#outcome ?? "";
		if (!text) return "";
		if (canRetryInterruptedTail(this.ctx)) {
			const key = this.ctx.keybindings.keysFor("app.retry")[0];
			if (key) {
				const hint = keyLabel(currentTheme(), key);
				const full = `${text} · ${hint} 重试`;
				return visibleWidth(full) <= width ? full : withKey(text, hint, width);
			}
		}
		return text;
	}

	#maintenance(): WorkingSpec | undefined {
		if (this.ctx.working === "compaction" || this.ctx.working === "retry" || this.ctx.working === "maintenance") {
			const row = this.ctx.hud.status.row();
			if (row?.kind === "working") return row.spec;
		}
		const background = this.ctx.hud.status.background.visible();
		return background ? backgroundSpec(background) : undefined;
	}

	#syncOmpTimer(wanted: boolean): void {
		if (!wanted || !this.#active.peek()) {
			this.#stopOmpTimer();
			return;
		}
		if (this.#ompTimer) return;
		// Only a visible clock rearms the next tick, including after a switch to tool history.
		this.#ompTimer = setTimeout(() => {
			this.#ompTimer = undefined;
			this.invalidate();
		}, 1000);
		this.#ompTimer.unref?.();
	}

	#stopOmpTimer(): void {
		if (!this.#ompTimer) return;
		clearTimeout(this.#ompTimer);
		this.#ompTimer = undefined;
	}

	#viewRunActive(): boolean {
		const { session, viewSession } = this.ctx;
		if (viewSession !== session) return viewSession.isStreaming || viewSession.runStartedAt !== undefined;
		return this.ctx.collabGuest ? this.ctx.eventController.mainRunActive : session.isRunActive;
	}

	#upsertJob(
		id: string,
		item: AsyncJobSnapshotItem | JobSnapshot | undefined,
		role: JobGroup["role"],
		active: boolean,
	): JobGroup {
		const existing = this.#jobs.get(id);
		const state = item ? jobState(item.status) : (existing?.state ?? "running");
		const label = item ? jobDisplayLabel(item) : (existing?.label ?? id);
		const endedAt = item && ("startTime" in item ? item.endTime : item.settledAtMs);
		const startedAt =
			item &&
			("startTime" in item
				? item.startTime
				: (item.startedAtMs ?? existing?.startedAt ?? (endedAt ?? Date.now()) - item.durationMs));
		// Wait progress has no deadline; only a fresh manager snapshot can replace it.
		const deadlineAt =
			item && "startTime" in item ? (item.type === "bash" ? item.deadlineAt : undefined) : existing?.deadlineAt;
		if (existing) {
			Object.assign(existing, {
				label,
				state,
				role,
				active,
				startedAt: startedAt ?? existing.startedAt,
				deadlineAt,
				endedAt: endedAt ?? existing.endedAt,
				seen: ++this.#groupSeq,
			});
			return existing;
		}
		const job: JobGroup = { id, label, role, state, active, startedAt, deadlineAt, endedAt, seen: ++this.#groupSeq };
		this.#jobs.set(id, job);
		return job;
	}

	#trimJobs(): void {
		if (this.#jobs.size <= 8) return;
		const inactive = [...this.#jobs.values()].filter(job => !job.active);
		if (inactive.length <= 8) return;
		inactive.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0) || b.seen - a.seen);
		for (let i = 8; i < inactive.length; i++) this.#jobs.delete(inactive[i]!.id);
	}

	#currentJobs(): JobGroup[] {
		const { viewSession } = this.ctx;
		const wake = !viewSession.isStreaming && this.#viewRunActive() ? viewSession.wakeSources : undefined;
		const snapshot = viewSession.getAsyncJobSnapshot({ recentLimit: 50 });
		const running = snapshot?.running ?? [];
		const activityStart = this.#jobActivityStart;
		const recent =
			(activityStart === undefined
				? snapshot?.recent
				: snapshot?.recent.filter(job => job.startTime >= activityStart)) ?? [];
		const current: JobGroup[] = [];
		const seen = new Set<string>();
		for (const id of wake?.jobs ?? []) {
			const item = running.find(job => job.id === id) ?? recent.find(job => job.id === id);
			current.push(this.#upsertJob(id, item, "wait", true));
			seen.add(id);
		}
		const waitForAgent = (id: string) => {
			const job = running.find(item => item.agentId === id);
			const key = job?.id ?? id;
			if (seen.has(key)) return;
			seen.add(key);
			current.push(this.#upsertJob(key, job, "wait", true));
		};
		for (const id of wake?.agents ?? []) waitForAgent(id);
		for (const call of this.#calls.values()) {
			for (const id of call.replyFrom ?? []) waitForAgent(id);
			for (const job of call.waitingFor ?? []) {
				if (seen.has(job.id)) continue;
				seen.add(job.id);
				const item = running.find(item => item.id === job.id) ?? recent.find(item => item.id === job.id);
				current.push(this.#upsertJob(job.id, item ?? job, "wait", true));
			}
		}
		for (const item of running) {
			if (seen.has(item.id)) continue;
			// Track subagents for their terminal rows without duplicating their live HUD rows.
			const job = this.#upsertJob(item.id, item, "bg", true);
			if (item.type !== "task") current.push(job);
			seen.add(item.id);
		}
		for (const job of this.#jobs.values()) {
			if (!job.active || seen.has(job.id)) continue;
			const item = recent.find(item => item.id === job.id);
			if (item) {
				job.label = jobDisplayLabel(item);
				job.state = jobState(item.status);
			} else if (job.state === "running") {
				// An elapsed wait is not evidence that an unlisted job finished.
				this.#jobs.delete(job.id);
				continue;
			}
			job.active = false;
			job.endedAt = item?.endTime ?? job.endedAt ?? Date.now();
			job.seen = ++this.#groupSeq;
		}
		// The first render (including after a display switch) may not have seen the job run.
		for (let i = 0; i < Math.min(8, recent.length); i++) {
			const item = recent[i]!;
			if (!this.#jobs.has(item.id)) this.#upsertJob(item.id, item, "bg", false);
		}
		this.#trimJobs();
		return current;
	}

	/** Project the same tool cards and grouped reads that concise shows, independent of their result text. */
	#recentTools(browsing: boolean) {
		const live: CompactToolRow[] = [];
		const frozen: CompactToolRow[] = [];
		const history: CompactRow[] = [];
		let hasHistory = false;
		const retained = new Map(this.#frozenTools.map(row => [row.id, row]));
		const limit = 4;
		let snapshot: AsyncJobSnapshot | null | undefined;
		const jobOwnsRow = (id: string): boolean => {
			if (this.#jobs.has(id)) return true;
			if (snapshot === undefined) snapshot = this.ctx.viewSession.getAsyncJobSnapshot({ recentLimit: 8 });
			return (
				snapshot?.running.some(job => job.id === id) === true ||
				snapshot?.recent.some(job => job.id === id) === true
			);
		};
		let previous: CompactToolRow | undefined;
		const fits = (status: TspCardStatus, at: number): boolean => {
			if (browsing) return true;
			if (isLiveTool(status)) return live.length < limit;
			return frozen.length < limit || at > frozen.at(-1)!.at || previous !== undefined;
		};
		const keep = (
			id: string,
			item: DatedRow,
			status: TspCardStatus,
			operation?: string | null,
			openWait?: boolean,
			jobId?: string,
		): void => {
			const last = previous;
			previous = undefined;
			if (browsing) {
				history.push(item.row);
				return;
			}
			if (isLiveTool(status)) {
				live.push({ id, ...item });
				return;
			}
			const current: CompactToolRow = { id, ...item, operation: operation ?? undefined, openWait, jobId };
			const success =
				operation !== null && status === "done" && item.row.tone === "muted" && item.row.icon !== "status.pending";
			if (
				success &&
				last &&
				last.row.tool?.name === item.row.tool?.name &&
				last.row.icon === item.row.icon &&
				last.operation === operation
			) {
				previous = last;
				last.count = (last.count ?? 1) + 1;
				// A group spans wall time, not the sum of overlapping calls.
				const start =
					last.startedAt !== undefined && item.startedAt !== undefined
						? Math.min(last.startedAt, item.startedAt)
						: undefined;
				if (item.at > last.at) {
					Object.assign(last, item, { id });
					frozen.sort((a, b) => b.at - a.at);
				}
				last.startedAt = start;
				return;
			}
			const index = frozen.findIndex(other => item.at > other.at);
			if (index < 0) frozen.push(current);
			else frozen.splice(index, 0, current);
			const dropped = frozen.length > limit ? frozen.pop() : undefined;
			if (success && dropped !== current) previous = current;
		};
		const blocks = this.ctx.shell.transcript.shownBlocks();
		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		for (let index = blocks.length - 1; index >= 0; index--) {
			const entry = this.ctx.transcriptEntry(blocks[index]!);
			if (entry?.kind !== "tool") {
				if (
					entry?.kind === "exec" ||
					(entry?.kind === "message" && compactTurnPrompt(entry.message, this.ctx.focusedAgentId !== undefined))
				)
					previous = undefined;
				continue;
			}
			if (entry.fileChange) continue;
			const { call, group } = entry.tool;
			if (call) {
				retained.delete(call.id);
				const status = call.status();
				const facts = call.facts;
				const settledAt = facts.settledAt();
				if (
					!fits(status, settledAt ?? call.calledAt) ||
					call.hidesActivity() ||
					facts.presentation() === "hidden"
				) {
					previous = undefined;
					continue;
				}
				const result = facts.result();
				const details = result?.details;
				const jobId = call.name === "bash" ? asyncJobId(details) : undefined;
				hasHistory ||= !isLiveTool(status);
				if (!browsing && jobId && jobOwnsRow(jobId)) {
					previous = undefined;
					continue;
				}
				const args = facts.args();
				let operation: string | null | undefined;
				if (call.name === "edit" || call.name === "apply_patch") operation = commonEditOperation(details);
				else if (isRecord(args)) {
					if (typeof args.action === "string") operation = args.action;
					else if (typeof args.op === "string") operation = args.op;
				}
				const unanswered =
					call.name === "ask" &&
					isUnansweredAskTimeout(details, result?.content.find(part => part.type === "text")?.text);
				keep(
					call.id,
					toolRow(
						cwd,
						call.name,
						args,
						call.calledAt,
						status,
						details,
						facts.startedAt(),
						settledAt,
						browsing,
						unanswered,
						operation === null,
					),
					status,
					operation,
					call.name === "wait" && status === "done" && isOpenWaitDetails(details),
					jobId,
				);
			} else if (group) {
				const entries = group.entries();
				for (let i = entries.length - 1; i >= 0; i--) {
					const read = entries[i]!;
					retained.delete(read.id);
					const status =
						read.status === "pending"
							? group.sealed()
								? "cancelled"
								: read.startedAt !== undefined
									? "running"
									: "pending"
							: read.status === "error"
								? "error"
								: "done";
					if (!fits(status, read.settledAt ?? read.timestamp) || group.presentation(read) === "hidden") {
						previous = undefined;
						continue;
					}
					hasHistory ||= !isLiveTool(status);
					keep(
						read.id,
						toolRow(
							cwd,
							"read",
							read.args,
							read.timestamp,
							status,
							read.result?.details,
							read.startedAt,
							read.settledAt,
							browsing,
						),
						status,
					);
				}
			}
		}
		// The transcript replaces an open poll with its successor; don't resurrect the displaced card.
		for (const [id, row] of retained) if (row.openWait) retained.delete(id);
		if (retained.size > 0) {
			// A view rebuild may collapse committed cards.
			const onBranch = this.#frozenToolsOnBranch(retained);
			for (let i = onBranch.length - 1; i >= 0; i--) {
				const row = onBranch[i]!;
				previous = undefined;
				hasHistory = true;
				if (fits("done", row.at) && (browsing || !row.jobId || !jobOwnsRow(row.jobId))) {
					keep(row.id, row, "done", row.operation, row.openWait, row.jobId);
				}
			}
		}
		if (!browsing) this.#frozenTools = frozen;
		return { live, frozen, history, hasHistory };
	}

	#frozenToolsOnBranch(rows: Map<string, CompactToolRow>): CompactToolRow[] {
		const kept: CompactToolRow[] = [];
		for (const entry of this.ctx.viewSession.sessionManager.getBranch()) {
			if (rows.size === 0) break;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const part of entry.message.content) {
				if (part.type !== "toolCall") continue;
				const row = rows.get(part.id);
				if (!row) continue;
				kept.push(row);
				rows.delete(part.id);
			}
		}
		return kept;
	}

	#contentRows(width: number, contentWidth: number, limit: number, current: JobGroup[]): CompactRow[] {
		const extra = current.length - limit;
		const rows = current
			.slice(0, limit)
			.map((job, index) =>
				this.#jobRow(job, width, extra > 0 && index === limit - 1 ? `+${extra} (/jobs)` : "", contentWidth),
			);
		if (rows.length === limit) return rows;
		const { live, frozen: tools } = this.#toolRows();
		for (const { row } of live.slice(0, limit - rows.length)) rows.push(row);
		if (rows.length === limit) return rows;
		const frozen: DatedRow[] = tools.map(item => {
			const tool = item.row.tool;
			if (!tool || !item.count) return item;
			return {
				at: item.at,
				row: {
					...item.row,
					tool: {
						...tool,
						name: `${tool.name} ×${item.count}`,
						grouped: true,
						took: item.startedAt === undefined ? "—" : formatDuration(item.at - item.startedAt),
					},
				},
			};
		});
		const jobs = [...this.#jobs.values()].filter(job => !job.active).sort((a, b) => b.seen - a.seen);
		for (const job of jobs) frozen.push({ row: this.#jobRow(job, width), at: job.endedAt ?? 0 });
		frozen.sort((a, b) => b.at - a.at);
		for (const { row } of frozen) {
			rows.push(row);
			if (rows.length === limit) break;
		}
		return rows;
	}

	#jobRow(group: JobGroup, width: number, suffix = "", contentWidth = width): CompactRow {
		const settled = group.state !== "running";
		const tag = !settled
			? group.role === "wait"
				? "wait"
				: "bg"
			: group.state === "completed"
				? "done"
				: group.state === "failed"
					? "failed"
					: "cancel";
		const tone = !settled
			? group.role === "wait"
				? "accent"
				: "muted"
			: group.state === "failed"
				? "error"
				: group.state === "cancelled"
					? "warning"
					: "muted";
		const now = Date.now();
		let timing = "";
		if (group.startedAt !== undefined && (group.role === "wait" || group.deadlineAt !== undefined)) {
			timing = ` · ${elapsedLabel(group.startedAt, group.endedAt ?? now)}`;
		}
		if (!settled && group.deadlineAt !== undefined) {
			const seconds = Math.ceil((group.deadlineAt - now) / 1000);
			timing += seconds > 0 ? ` · 剩余 ${secondsLabel(seconds)}` : " · 已到时限";
		}
		const label = cleanLine(group.id === group.label ? `#${group.id}` : `#${group.id} · ${group.label}`);
		const suffixWidth = visibleWidth(suffix);
		const tight = suffixWidth > width;
		const budget = tight ? contentWidth - compactIconWidth(currentTheme().symbols) - tag.length - 2 : width;
		const room = budget - suffixWidth - (suffix ? 2 : 0);
		if (visibleWidth(timing) >= room) timing = "";
		const detail = truncateToWidth(label, Math.max(0, room - visibleWidth(timing))) + timing;
		return {
			tag,
			tight,
			text: detail && suffix ? `${detail}  ${suffix}` : detail || suffix,
			tone,
			detailTone: settled ? "dim" : "text",
			animated: group.active && group.state === "running",
			iconRunning: group.active && group.state === "running",
			...(group.state === "completed"
				? { icon: "status.success" as const }
				: group.state === "failed"
					? { icon: "status.error" as const }
					: group.state === "cancelled"
						? { icon: "status.pending" as const }
						: {}),
		};
	}

	#currentCall(): { call: TrackedCall; running: number } | undefined {
		// A backgrounded call's job keeps its own `bg` content row: it is not the
		// work the OMP row announces.
		let prepared = this.#generating ? this.#calls.get(this.#generating.id) : undefined;
		let firstRunning: TrackedCall | undefined;
		let running = 0;
		for (const call of this.#calls.values()) {
			if (!call.started) prepared ??= call;
			else if (!call.background) {
				firstRunning ??= call;
				running++;
			}
		}
		const call = firstRunning ?? prepared;
		return call ? { call, running } : undefined;
	}
}
