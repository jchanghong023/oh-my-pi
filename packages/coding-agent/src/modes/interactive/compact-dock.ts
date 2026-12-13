import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ThinkingContent, ToolCall } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type Accessor, computed, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { replaceTabs, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspCardStatus } from "@oh-my-pi/pi-wire";
import type { AsyncJobManagerApi } from "../../async/job-manager";
import { jobDisplayLabel } from "../../async/job-label";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import { isLocalAgentSession } from "../../session/agent-session-handle";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import { isSettledJobFrame } from "../../session/transcript/tool-execution";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../session/transcript/thinking-display";
import type { CoordinationDetails, JobSnapshot } from "../../tools/details/wait";
import { backgroundSpec } from "../../ui/dock/status";
import { type WorkingSpec, workingMessage } from "../../ui/dock/working";
import { keyLabel } from "../../ui/keys/hints";
import { activityClock, activitySummary } from "../../ui/overlays/pickers/agent-hub-model";
import { shortenPath } from "../../utils/render-utils";
import { truncateToWidth, wrapTextWithAnsi } from "../../utils/text-width";
import { CompactFileDiff } from "../compact-file-diff";
import { type CompactToolSummary, summarizeCompactTool } from "../compact-tool-summary";
import { decodeStreamedToolArgs } from "../controllers/tool-args-reveal";
import type { InteractiveModeContext } from "../types";
import { toolCallSummary } from "../view-model/overlays/agent-activity";
import { type CompactRow, compactIconWidth, mountCompactDock } from "./compact-dock-view";
import type { SessionStatusLine } from "./status-line";

export { compactIconWidth };

type ModelStage = "waiting" | "thinking" | "replying" | "tool-arguments";

const MODEL_WORDS: Record<ModelStage, string> = {
	waiting: "Waiting for model",
	thinking: "Thinking",
	replying: "Responding",
	"tool-arguments": "Preparing call",
};

type ToolCategory = "read" | "exec" | "write" | "call" | "prepare";

const ACTION_WORDS: Record<ToolCategory, string> = {
	read: "Reading",
	exec: "Running",
	write: "Writing",
	call: "Calling",
	prepare: "Preparing call",
};

/** Job and status tags align; tool rows have their own concise layout. */
const ROW_TAGS = ["think", "omp", "wait", "bg", "done", "failed", "cancel"] as const;

/** The tag cell the block painter reserves (`COMPACT_TAG_WIDTH` in its view pins the same width). */
const TAG_WIDTH = Math.max(...ROW_TAGS.map(tag => visibleWidth(tag)));

/** Cells the block painter draws before a row's text: pad, icon cell, icon gap, tag cell, tag gap. */
function rowLead(width: number): number {
	return (width > 1 ? 1 : 0) + compactIconWidth(currentTheme().symbols) + 1 + TAG_WIDTH + 2;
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
	/** Jobs named by an executing wait tool, not by an earlier poll. */
	waitingFor?: readonly JobSnapshot[];
};

type JobState = "running" | "completed" | "failed" | "cancelled";

type JobGroup = {
	id: string;
	label: string;
	role: "wait" | "bg";
	state: JobState;
	active: boolean;
	endedAt?: number;
	seen: number;
};

type DatedRow = { row: CompactRow; at: number };
type CompactToolRow = DatedRow & { id: string };

const isLiveTool = (status: TspCardStatus): boolean => status === "running" || status === "pending";

function toolRow(
	name: string,
	args: unknown,
	calledAt: number,
	status: TspCardStatus,
	details?: unknown,
	startedAt?: number,
	settledAt?: number,
): DatedRow {
	const meta = isRecord(details) ? details : undefined;
	const asyncState = isRecord(meta?.async) ? meta.async.state : undefined;
	if (status === "done" || status === "error") {
		if (meta?.cancelled === true || asyncState === "cancelled") status = "cancelled";
		else if (asyncState === "failed") status = "error";
	}
	const summary = toolCallSummary(name, args);
	const gist = activitySummary(summary);
	const file = summarizeCompactTool(name, args).file;
	let target = file?.path;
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
			target = `${shortenPath(target)} → ${shortenPath(move)}`;
			operation = "tool.move";
		} else if ((result?.op ?? request?.op) === "delete") {
			operation = "tool.delete";
		}
	} else if (name === "write" && !target && typeof meta?.resolvedPath === "string") {
		target = meta.resolvedPath;
	}
	if (target) {
		if (operation !== "tool.move") target = shortenPath(target);
		target += file?.countSuffix ?? "";
	}
	const intent = summary.summaryIsToolIntent ? gist : file?.intent;
	const text = target ? (intent && intent !== target ? `${target} · ${intent}` : target) : gist;
	const icon =
		status === "done"
			? (operation ?? "status.success")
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
		row: {
			tag: "tool",
			text: clean(text),
			tone: status === "error" ? "error" : status === "cancelled" ? "warning" : live ? "accent" : "muted",
			detailTone: live ? "text" : "dim",
			icon,
			iconRunning: status === "running",
			tool: {
				name: clean(name),
				clock: activityClock(calledAt),
				took,
				startedAt: status === "running" ? startedAt : undefined,
			},
		},
	};
}

/** Only display facts; the session remains the owner of the full tool state. */
export interface CompactDockContext {
	readonly displayMode: string;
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
}

function clean(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value))).replace(/[\r\n]+/g, " ");
}

function fitThinkingLine(text: string, width: number): string {
	if (!text || width <= 0) return "";
	const rows = wrapTextWithAnsi(text, width);
	return rows.findLast(row => row.trim() && visibleWidth(row) <= width)?.trim() ?? "";
}

function outcomeOf(messages: readonly AgentMessage[]): string | undefined {
	const last = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!last) return undefined;
	if (last.stopReason === "error") return `Failed: ${clean(last.errorMessage ?? "unknown error")}`;
	if (last.stopReason === "aborted") return "Interrupted";
	return undefined;
}

function waitedJobs(details: unknown): readonly JobSnapshot[] | undefined {
	if (!isRecord(details) || details.op !== "wait" || !Array.isArray(details.jobs)) return undefined;
	return (details as Partial<CoordinationDetails>).jobs;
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

function categoryOf(name: string, summary: CompactToolSummary, started: boolean): ToolCategory {
	if (!started) return "prepare";
	if (summary.file) return summary.file.category === "read" ? "read" : "write";
	return name === "bash" ? "exec" : "call";
}

/** Newest displayable line of the thinking block, unfitted; empty for placeholder-only content. */
function compactThinkingLine(source: string, proseOnly: boolean): string {
	const formatted = formatThinkingForDisplay(source, proseOnly);
	if (!hasDisplayableThinking(source, formatted)) return "";
	const line = formatted.split("\n").findLast(row => {
		const value = clean(row).trim();
		return !!value && !/^[.…\s]+$/.test(value);
	});
	return line ? clean(line).trim() : "";
}

/** Owns the live six-row activity block without changing session or transcript facts. */
export class CompactDock {
	readonly #active = signal(false);
	readonly #diff: CompactFileDiff;
	readonly #calls = new Map<string, TrackedCall>();
	readonly #jobs = new Map<string, JobGroup>();
	#frozenTools: readonly CompactToolRow[] = [];
	readonly #toolRowsEpoch = signal(0);
	readonly #toolRows = computed(() => {
		this.#toolRowsEpoch();
		return this.#recentTools(4);
	});
	#stage: ModelStage | null = null;
	#started = false;
	#summary = "";
	readonly #thinkingLines = new WeakMap<ThinkingContent, { source: string; proseOnly: boolean; line: string }>();
	#outcome?: string;
	#nativeActivityHeight = 0;
	#groupSeq = 0;
	#ompTimer?: NodeJS.Timeout;
	#jobManager?: AsyncJobManagerApi;
	#unsubscribeJobs?: () => void;
	readonly invalidate: () => void;

	constructor(
		private readonly ctx: CompactDockContext,
		private readonly asyncWaitLabel: Accessor<string | undefined> = () => undefined,
		private readonly trailer: Accessor<string | undefined> = () => undefined,
	) {
		const invalidate = () => this.invalidate();
		const terminalDiffRows = computed(() => {
			const { rows } = ctx.shell.size();
			return Math.max(0, rows - (ctx.shell.rowsBelow("compactDiff") ?? rows));
		});
		this.#diff = new CompactFileDiff(
			ctx,
			() => (ctx.shell.native() ? this.#nativeDiffRows() : terminalDiffRows()),
			() => {
				const view = ctx.viewSession;
				return isLocalAgentSession(view) ? view.sessionManager.branchNavigationRevision : null;
			},
			invalidate,
		);
		const repaint = mountCompactDock(
			ctx.shell.dock,
			ctx.shell.native,
			this.#active,
			() => ctx.shell.size().columns,
			width => this.#activityRows(width),
			width => this.#diff.render(width),
			() => ctx.interruptFromPointer(),
			() => this.trailer(),
		);
		// Wake-state refreshes arrive only as repaints; this is where a countdown
		// rejected while work was pending gets armed once the dock settles.
		this.invalidate = () => {
			this.#syncOmpTimer();
			repaint();
		};
		this.#syncJobs();
	}

	setActive(active: boolean): void {
		if (this.#active.peek() === active) return;
		this.#active.set(active);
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

	observe(event: AgentSessionEvent): void {
		this.#stage = nextModelStage(this.#stage, event);
		this.#trackCalls(event);
		this.#trackThinking(event);
		// Diffs stay current for a switch into compact mid-turn.
		this.#diff.observe(event);
		this.invalidate();
	}

	restore(transcriptMessages?: readonly AgentMessage[]): void {
		if (!this.#active.peek() || this.ctx.shell.transcript.staged) return;
		this.#syncJobs();
		this.#seedPendingCalls();
		const state = this.ctx.viewSession.agent.state;
		this.#diff.restore(state.messages);
		this.#seedHistory(transcriptMessages ?? state.messages, transcriptMessages !== undefined);
		this.#toolRowsEpoch.set(this.#toolRowsEpoch.peek() + 1);
		if (this.#outcome === undefined && !this.#viewRunActive()) {
			const last = state.messages.at(-1);
			if (last?.role === "assistant") this.#outcome = outcomeOf([last]);
			else if (this.ctx.viewSession.hasAbortedToolCallTail) this.#outcome = "Interrupted";
		}
		this.invalidate();
	}

	resetActivity(preserveBranchTools = false): void {
		this.#calls.clear();
		this.#stage = null;
		this.#started = false;
		this.#summary = "";
		this.#outcome = undefined;
		this.#nativeActivityHeight = 0;
		this.#frozenTools = preserveBranchTools
			? this.#frozenToolsOnBranch(new Map(this.#frozenTools.map(row => [row.id, row])))
			: [];
		this.#toolRowsEpoch.set(this.#toolRowsEpoch.peek() + 1);
		this.#jobs.clear();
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
		// Up/Down belong to the composer (history and cursor movement); the diff
		// scrolls with PageUp/PageDown/Home/End and closes on Esc.
		if (key === "up" || key === "down") return false;
		return this.#active.peek() && this.#diff.handleKey(key);
	}

	/** The rows this block paints at `width`: summary, OMP action, then up to four content rows. */
	render(width: number): readonly CompactRow[] {
		return this.#activityRows(width);
	}

	toggleDetails(): boolean {
		return this.#active.peek() && this.#diff.toggle();
	}

	#syncJobs(): void {
		const manager = this.ctx.session.asyncJobManager;
		if (manager === this.#jobManager) return;
		this.#unsubscribeJobs?.();
		this.#jobManager = manager;
		this.#unsubscribeJobs = manager?.onJobsChanged(() => this.invalidate());
	}

	#seedHistory(messages: readonly AgentMessage[], replayed: boolean): void {
		if (messages.length > 0) this.#started = true;
		if (replayed || !this.#summary) {
			const stream = this.ctx.viewSession.agent.state.streamMessage;
			const live = stream?.role === "assistant" ? this.#thinkingLine(stream) : "";
			if (live) this.#summary = live;
			for (let index = messages.length - 1; !live && index >= 0; index--) {
				const message = messages[index]!;
				if (message.role !== "assistant") continue;
				const line = this.#thinkingLine(message);
				if (!line) continue;
				this.#summary = line;
				break;
			}
		}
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

	#trackCalls(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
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
					this.#started = true;
					this.#outcome = undefined;
				}
				return;
			case "agent_end":
				// A superseded end owns no teardown; the viewed live run keeps its rows.
				if (this.#viewRunActive()) return;
				this.#outcome =
					outcomeOf(event.messages) ??
					(this.ctx.viewSession.hasAbortedToolCallTail ? "Interrupted" : this.#outcome);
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
				const canSucceedWithoutResult =
					event.type === "auto_compaction_end" &&
					(event.action === "handoff" || event.action === "shake" || event.action === "spotlight");
				this.#outcome = undefined;
				if (event.aborted) this.#outcome = "Compaction cancelled";
				else if (!event.skipped && !event.result && (event.errorMessage || !canSucceedWithoutResult)) {
					this.#outcome = `Failed: ${clean(event.errorMessage ?? "compaction")}`;
				}
				return;
			}
			case "auto_retry_end":
				this.#outcome = event.success
					? undefined
					: event.finalError === "Retry cancelled"
						? event.finalError
						: `Failed: ${clean(event.finalError ?? "retry")}`;
				return;
			case "tool_execution_start": {
				const call = this.#calls.get(event.toolCallId);
				if (call) {
					call.name = event.toolName;
					call.args = event.args;
					call.intent = event.intent ?? call.intent;
					call.started = true;
				} else {
					this.#calls.set(event.toolCallId, {
						id: event.toolCallId,
						name: event.toolName,
						args: event.args,
						intent: event.intent,
						started: true,
					});
				}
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
					call.waitingFor = waitedJobs(details);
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
			case "message_update": {
				if (event.message.role !== "assistant") return;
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
			});
		}
	}

	#activityRows(width: number): readonly CompactRow[] {
		if (this.ctx.displayMode !== "compact") {
			this.#nativeActivityHeight = 0;
			return [];
		}
		// The terminal draws the upstream tool frame around these rows; native (Tern)
		// has its own chrome and keeps the full width.
		const frame = this.ctx.shell.native() ? 0 : 4;
		const inset = Math.min(1, Math.max(0, width - 1));
		const contentWidth = width - inset - frame;
		if (contentWidth < 1) {
			this.#nativeActivityHeight = 0;
			return [];
		}
		// The row painter prepends pad + status glyph + the block's widest tag and then
		// truncates the whole row to the frame's inner width: budget the text below that
		// lead so `truncate(cx.width)` never eats it (the `+N (/jobs)` marker included).
		const textWidth = Math.max(1, contentWidth - rowLead(width));
		const activity = this.ctx.statusLine.activityState();
		const rows: CompactRow[] = [];
		const summary = fitThinkingLine(this.#summary, textWidth);
		if (summary) {
			rows.push({
				tag: "think",
				text: summary,
				tone: "muted",
				detailTone: "text",
				animated: activity.running && !activity.awaiting,
			});
		}
		const maintenance = this.#maintenance();
		if (this.#started || maintenance) rows.push(this.#ompRow(activity, maintenance));
		if (rows.length === 0) {
			this.#nativeActivityHeight = 0;
			return [];
		}
		rows.push(...this.#contentRows(textWidth, 4));
		this.#nativeActivityHeight = frame === 0 ? rows.length : 0;
		return rows.map(row => fitRow(row, textWidth));
	}

	#ompRow(activity: { running: boolean; awaiting: boolean }, maintenance: WorkingSpec | undefined): CompactRow {
		if (activity.awaiting) {
			return {
				tag: "omp",
				text: "Waiting for your answer",
				tone: "warning",
				detailTone: "text",
				animated: false,
			};
		}
		if (maintenance) {
			const text = clean(workingMessage(maintenance, Date.now(), key => keyLabel(currentTheme(), key)));
			return {
				tag: "omp",
				text,
				tone: maintenance.variant?.kind === "retry" ? "warning" : "accent",
				detailTone: "muted",
				animated: activity.running,
				...(maintenance.interruptKey ? { action: "interrupt" as const } : {}),
			};
		}
		const wait = this.asyncWaitLabel();
		if (wait) {
			return {
				tag: "omp",
				text: clean(wait),
				tone: "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		const current = this.#currentCall();
		if (current) {
			const { call, running } = current;
			const summary = summarizeCompactTool(call.name, call.args, call.intent);
			const category = categoryOf(call.name, summary, call.started);
			const target =
				summary.command ?? (summary.file ? shortenPath(summary.file.path) : undefined) ?? summary.detail;
			const extra = running > 1 ? ` +${running - 1}` : "";
			const text = [ACTION_WORDS[category], call.name, target].filter(Boolean).join(" · ");
			return {
				tag: "omp",
				text: clean(`${text}${extra}`),
				tone: call.started && category === "call" ? "accent" : "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		if (this.#stage) {
			return {
				tag: "omp",
				text: MODEL_WORDS[this.#stage],
				tone: "muted",
				detailTone: "text",
				animated: activity.running,
			};
		}
		if (this.#outcome) {
			return {
				tag: "omp",
				text: this.#outcomeText(),
				tone: this.#outcome.startsWith("Failed") ? "error" : "warning",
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
			text: "Waiting for input",
			tone: "muted",
			detailTone: "dim",
			animated: false,
		};
	}

	#outcomeText(): string {
		let text = this.#outcome ?? "";
		if (!text) return "";
		if (!this.ctx.viewSession.isStreaming && this.ctx.viewSession.hasAbortedToolCallTail) {
			const key = this.ctx.keybindings.keysFor("app.retry")[0] ?? "f5";
			text += ` · ${keyLabel(currentTheme(), key)} to retry`;
		}
		return text;
	}

	#maintenance(): WorkingSpec | undefined {
		if (this.ctx.working === "compaction" || this.ctx.working === "retry" || this.ctx.working === "maintenance") {
			const row = this.ctx.hud.status.row();
			if (row?.kind === "working") return row.spec;
		}
		if (this.ctx.working !== undefined) return undefined;
		const background = this.ctx.hud.status.background.visible();
		return background ? backgroundSpec(background) : undefined;
	}

	#syncOmpTimer(): void {
		const wanted = this.#active.peek() && this.ctx.working === "retry";
		if (!wanted) {
			this.#stopOmpTimer();
			return;
		}
		if (this.#ompTimer) return;
		this.#ompTimer = setInterval(() => this.invalidate(), 1000);
		this.#ompTimer.unref?.();
	}

	#stopOmpTimer(): void {
		if (!this.#ompTimer) return;
		clearInterval(this.#ompTimer);
		this.#ompTimer = undefined;
	}

	#viewRunActive(): boolean {
		const { session, viewSession } = this.ctx;
		return viewSession === session
			? session.isRunActive
			: viewSession.isStreaming || viewSession.runStartedAt !== undefined;
	}

	#wakeJobs(): readonly string[] {
		const { session, viewSession } = this.ctx;
		if (viewSession.isStreaming || !this.#viewRunActive()) return [];
		const local = viewSession === session ? session : isLocalAgentSession(viewSession) ? viewSession : undefined;
		return local?.wakeSources?.jobs ?? [];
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
		if (existing) {
			Object.assign(existing, { label, state, role, active, endedAt, seen: ++this.#groupSeq });
			return existing;
		}
		const job: JobGroup = { id, label, role, state, active, endedAt, seen: ++this.#groupSeq };
		this.#jobs.set(id, job);
		this.#trimJobs();
		return job;
	}

	#trimJobs(): void {
		if (this.#jobs.size <= 8) return;
		const inactive = [...this.#jobs.values()].filter(job => !job.active).sort((a, b) => a.seen - b.seen);
		for (const job of inactive) {
			if (this.#jobs.size <= 8) break;
			this.#jobs.delete(job.id);
		}
	}

	#currentJobs(): JobGroup[] {
		const awaited = this.#wakeJobs();
		const snapshot = this.ctx.viewSession.getAsyncJobSnapshot({ recentLimit: 50 });
		const running = snapshot?.running ?? [];
		const recent = snapshot?.recent ?? [];
		const current: JobGroup[] = [];
		const seen = new Set<string>();
		for (const id of awaited) {
			const item = running.find(job => job.id === id) ?? recent.find(job => job.id === id);
			current.push(this.#upsertJob(id, item, "wait", true));
			seen.add(id);
		}
		for (const call of this.#calls.values()) {
			if (!call.waitingFor) continue;
			for (const job of call.waitingFor) {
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
				job.state = "completed";
			}
			job.active = false;
			job.endedAt = item?.endTime ?? Date.now();
			job.seen = ++this.#groupSeq;
		}
		return current;
	}

	/** Project the same tool cards and grouped reads that concise shows, independent of their result text. */
	#recentTools(limit: number): { live: CompactToolRow[]; frozen: readonly CompactToolRow[] } {
		const live: CompactToolRow[] = [];
		const frozen: CompactToolRow[] = [];
		const retained = new Map(this.#frozenTools.map(row => [row.id, row]));
		const fits = (status: TspCardStatus, at: number): boolean =>
			isLiveTool(status) ? live.length < limit : frozen.length < limit || at > frozen.at(-1)!.at;
		const keep = (id: string, row: DatedRow, status: TspCardStatus): void => {
			if (isLiveTool(status)) {
				live.push({ id, ...row });
				return;
			}
			const index = frozen.findIndex(item => row.at > item.at);
			if (index < 0) frozen.push({ id, ...row });
			else frozen.splice(index, 0, { id, ...row });
			if (frozen.length > limit) frozen.pop();
		};
		const blocks = this.ctx.shell.transcript.shownBlocks();
		for (let index = blocks.length - 1; index >= 0; index--) {
			const entry = this.ctx.transcriptEntry(blocks[index]!);
			if (entry?.kind !== "tool") continue;
			const { call, group } = entry.tool;
			if (call) {
				retained.delete(call.id);
				const status = call.status();
				const facts = call.facts;
				const settledAt = facts.settledAt();
				if (!fits(status, settledAt ?? call.calledAt) || call.hidesActivity() || facts.presentation() === "hidden")
					continue;
				keep(
					call.id,
					toolRow(
						call.name,
						facts.args(),
						call.calledAt,
						status,
						facts.result()?.details,
						facts.startedAt(),
						settledAt,
					),
					status,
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
					if (!fits(status, read.settledAt ?? read.timestamp) || group.presentation(read) === "hidden") continue;
					keep(
						read.id,
						toolRow(
							"read",
							read.args,
							read.timestamp,
							status,
							read.result?.details,
							read.startedAt,
							read.settledAt,
						),
						status,
					);
				}
			}
		}
		if (retained.size > 0) {
			// A view rebuild may collapse committed cards.
			for (const row of this.#frozenToolsOnBranch(retained)) {
				if (fits("done", row.at)) keep(row.id, row, "done");
			}
		}
		this.#frozenTools = frozen;
		return { live, frozen: this.#frozenTools };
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

	#contentRows(width: number, limit: number): CompactRow[] {
		const current = this.#currentJobs();
		const rows = current.slice(0, limit).map(job => this.#jobRow(job));
		const extra = current.length - rows.length;
		if (extra > 0) {
			const suffix = `  +${extra} (/jobs)`;
			const room = Math.max(0, width - visibleWidth(suffix));
			const last = rows.length - 1;
			rows[last] = { ...rows[last]!, text: `${truncateToWidth(rows[last]!.text, room)}${suffix}` };
		}
		if (rows.length === limit) return rows;
		const { live, frozen: tools } = this.#toolRows();
		for (const { row } of live.slice(0, limit - rows.length)) rows.push(row);
		if (rows.length === limit) return rows;
		const frozen: DatedRow[] = [...tools];
		const jobs = [...this.#jobs.values()].filter(job => !job.active).sort((a, b) => b.seen - a.seen);
		for (const job of jobs) frozen.push({ row: this.#jobRow(job), at: job.endedAt ?? 0 });
		frozen.sort((a, b) => b.at - a.at);
		for (const { row } of frozen) {
			rows.push(row);
			if (rows.length === limit) break;
		}
		return rows;
	}

	#jobRow(group: JobGroup): CompactRow {
		const settled = group.state !== "running";
		const tag = group.active
			? group.role === "wait"
				? "wait"
				: "bg"
			: group.state === "completed"
				? "done"
				: group.state === "failed"
					? "failed"
					: "cancel";
		const tone = group.active
			? group.role === "wait"
				? "accent"
				: "muted"
			: group.state === "failed"
				? "error"
				: group.state === "cancelled"
					? "warning"
					: "muted";
		return {
			tag,
			text: clean(`#${group.id} · ${group.label}`),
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
		let prepared: TrackedCall | undefined;
		let running = 0;
		for (const call of this.#calls.values()) {
			if (call.started && !call.background) running++;
			else if (!call.started) prepared ??= call;
		}
		for (const call of this.#calls.values()) if (call.started && !call.background) return { call, running };
		return prepared ? { call: prepared, running } : undefined;
	}

	#nativeDiffRows(): number {
		const { shell, composer } = this.ctx;
		const draftLines = composer.text().split("\n", 8).length;
		return Math.max(0, shell.size().rows - 8 - draftLines - this.#nativeActivityHeight);
	}
}
