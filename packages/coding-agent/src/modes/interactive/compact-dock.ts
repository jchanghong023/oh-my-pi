import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { replaceTabs, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AsyncJobManagerApi } from "../../async/job-manager";
import { jobDisplayLabel } from "../../async/job-label";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import { isSettledJobFrame } from "../../session/transcript/tool-execution";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../session/transcript/thinking-display";
import { backgroundSpec } from "../../ui/dock/status";
import { type WorkingSpec, workingMessage } from "../../ui/dock/working";
import { keyLabel } from "../../ui/keys/hints";
import { truncateToWidth, wrapTextWithAnsi } from "../../utils/text-width";
import { CompactFileDiff } from "../compact-file-diff";
import {
	type CompactPreviewState,
	type CompactToolSnapshot,
	CompactToolOutputPreview,
} from "../compact-tool-output-preview";
import { type CompactToolSummary, summarizeCompactTool } from "../compact-tool-summary";
import { decodeStreamedToolArgs } from "../controllers/tool-args-reveal";
import type { InteractiveModeContext } from "../types";
import { type CompactDockSlot, type CompactRow, mountCompactDock } from "./compact-dock-view";
import type { SessionStatusLine } from "./status-line";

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

/** Every tag {@link CompactDock} assigns; the block painter aligns all rows to the widest one. */
const ROW_TAGS = ["think", "omp", "wait", "bg", "done", "failed", "cancel", "tool"] as const;

/** The tag cell the block painter reserves (`COMPACT_TAG_WIDTH` in its view pins the same width). */
const TAG_WIDTH = Math.max(...ROW_TAGS.map(tag => visibleWidth(tag)));

/** Cells the block painter draws before a row's text: pad, status glyph, tag cell, tag gap. */
function rowLead(width: number): number {
	return (width > 1 ? 1 : 0) + 2 + TAG_WIDTH + 2;
}

/** Cut a row's text to the budget the painter leaves, so its own truncate never eats content. */
function fitRow(row: CompactRow, width: number): CompactRow {
	return row.text ? { ...row, text: truncateToWidth(row.text, width) } : row;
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
};

type JobState = "running" | "completed" | "failed" | "cancelled";

type JobGroup = {
	kind: "job";
	id: string;
	label: string;
	role: "wait" | "bg";
	state: JobState;
	active: boolean;
	seen: number;
};

/** Keep the current body plus the longest raw bodies seen, so short updates cannot shrink the block. */
function retainToolTexts(previous: readonly string[], next: string): string[] {
	if (!next) return [...previous];
	const all = [...new Set([...previous, next])];
	const lines = (text: string): number => text.split("\n").length;
	const mostLines = all.reduce((best, text) => (lines(text) > lines(best) ? text : best), all[0]!);
	const mostChars = all.reduce((best, text) => (text.length > best.length ? text : best), all[0]!);
	return [...new Set([next, mostLines, mostChars])];
}

type ToolGroup = {
	kind: "tool";
	id: string;
	toolName: string;
	target: string;
	/** Current body; `texts` keeps the longer recent bodies so shrinking output cannot shrink the block. */
	text: string;
	texts: string[];
	state: CompactPreviewState;
	active: boolean;
	seen: number;
};

type ContentGroup = JobGroup | ToolGroup;

/** Only display facts; the session remains the owner of the full tool state. */
export interface CompactDockContext {
	readonly displayMode: string;
	readonly viewSession: InteractiveModeContext["viewSession"];
	readonly shell: InteractiveModeContext["shell"];
	readonly composer: InteractiveModeContext["composer"];
	readonly effectiveHideThinkingBlock: boolean;
	readonly proseOnlyThinking: boolean;
	readonly hud: InteractiveModeContext["hud"];
	readonly statusLine: SessionStatusLine;
	readonly session: InteractiveModeContext["session"];
	readonly working: InteractiveModeContext["working"];
	readonly interruptFromPointer: InteractiveModeContext["interruptFromPointer"];
	readonly keybindings: InteractiveModeContext["keybindings"];
	readonly hyperlinks: () => boolean;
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

/**
 * Newest displayable prose line of the thinking block, unfitted. Empty when
 * thinking is hidden, the message carries no thinking, or only placeholder
 * text is left.
 */
export function compactThinkingLine(
	message: AgentMessage | null | undefined,
	proseOnly: boolean,
	hidden: boolean,
): string {
	if (hidden || message?.role !== "assistant") return "";
	const block = message.content.findLast(item => item.type === "thinking");
	if (!block) return "";
	const formatted = formatThinkingForDisplay(block.thinking, proseOnly);
	if (!hasDisplayableThinking(block.thinking, formatted)) return "";
	const line = formatted.split("\n").findLast(row => {
		const value = clean(row).trim();
		return !!value && !/^[.…\s]+$/.test(value);
	});
	return line ? clean(line).trim() : "";
}

/** Owns the live-only five-row activity block without changing session or transcript facts. */
export class CompactDock {
	readonly #active = signal(false);
	readonly #output: CompactToolOutputPreview;
	readonly #diff: CompactFileDiff;
	readonly #calls = new Map<string, TrackedCall>();
	readonly #groups = new Map<string, ContentGroup>();
	#stage: ModelStage | null = null;
	#started = false;
	#summary = "";
	#summaryCache?: { source: string; proseOnly: boolean; line: string };
	#outcome?: string;
	#activityHeightCached = 0;
	#groupSeq = 0;
	#ompTimer?: NodeJS.Timeout;
	#jobManager?: AsyncJobManagerApi;
	#unsubscribeJobs?: () => void;
	readonly invalidate: () => void;

	constructor(
		private readonly ctx: CompactDockContext,
		slot: CompactDockSlot,
		private readonly asyncWaitLabel: Accessor<string | undefined> = () => undefined,
		private readonly trailer: Accessor<string | undefined> = () => undefined,
	) {
		const invalidate = () => this.invalidate();
		this.#diff = new CompactFileDiff(
			ctx,
			() => Math.max(0, this.#availableRows() - this.#activityHeight()),
			invalidate,
		);
		this.#output = new CompactToolOutputPreview(
			{
				get viewSession() {
					return ctx.viewSession;
				},
				get shell() {
					return ctx.shell;
				},
			},
			invalidate,
		);
		const repaint = mountCompactDock(
			slot,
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
			this.#output.reconcile();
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
			this.#output.clear();
			this.#diff.close();
			this.#stopOmpTimer();
		}
	}

	observe(event: AgentSessionEvent): void {
		this.#stage = nextModelStage(this.#stage, event);
		this.#trackCalls(event);
		this.#trackThinking(event);
		// Diffs stay current for a switch into compact mid-turn. Output comes
		// from the session's retained live facts, so it survives this switch.
		this.#diff.observe(event);
		this.invalidate();
	}

	restore(): void {
		if (!this.#active.peek()) return;
		this.#syncJobs();
		this.#seedPendingCalls();
		this.#output.restore();
		const messages = this.ctx.viewSession.agent.state.messages;
		this.#diff.restore(messages);
		this.#seedHistory(messages);
		this.invalidate();
	}

	clear(): void {
		this.#calls.clear();
		this.#stage = null;
		this.#started = false;
		this.#summary = "";
		this.#summaryCache = undefined;
		this.#outcome = undefined;
		this.#groups.clear();
		this.#groupSeq = 0;
		this.#stopOmpTimer();
		this.#unsubscribeJobs?.();
		this.#unsubscribeJobs = undefined;
		this.#jobManager = undefined;
		this.#output.clear();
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

	/** The rows this block paints at `width`: summary, OMP action, then up to three content rows. */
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

	#seedHistory(messages: readonly AgentMessage[]): void {
		if (messages.length > 0) this.#started = true;
		if (!this.#summary && !this.ctx.effectiveHideThinkingBlock) {
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index]!;
				if (message.role !== "assistant") continue;
				const line = this.#thinkingLine(message);
				if (!line) continue;
				this.#summary = line;
				break;
			}
		}
		if (this.#outcome !== undefined || this.ctx.session.isRunActive) return;
		const last = messages.at(-1);
		if (last?.role === "assistant") this.#outcome = outcomeOf([last]);
		else if (this.ctx.viewSession.hasAbortedToolCallTail) this.#outcome = "Interrupted";
	}

	#trackThinking(event: AgentSessionEvent): void {
		if (this.ctx.effectiveHideThinkingBlock) return;
		if (event.type !== "message_update" && event.type !== "message_end") return;
		if (event.message.role !== "assistant") return;
		const line = this.#thinkingLine(event.message);
		if (line) this.#summary = line;
	}

	#thinkingLine(message: AgentMessage): string {
		const source =
			message.role === "assistant"
				? message.content.findLast(item => item.type === "thinking")?.thinking
				: undefined;
		const cached = this.#summaryCache;
		if (cached && cached.source === source && cached.proseOnly === this.ctx.proseOnlyThinking) return cached.line;
		const line = compactThinkingLine(message, this.ctx.proseOnlyThinking, false);
		this.#summaryCache = { source: source ?? "", proseOnly: this.ctx.proseOnlyThinking, line };
		return line;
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
				// A superseded end (or a focused worker's, while main runs) owns no
				// teardown here; the live run keeps its rows.
				if (this.ctx.session.isRunActive) return;
				this.#outcome =
					outcomeOf(event.messages) ?? (this.ctx.viewSession.hasAbortedToolCallTail ? "Interrupted" : undefined);
				this.#calls.clear();
				this.#stage = null;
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

	/** Recover dispatched and background calls after a display or focus switch. */
	#seedPendingCalls(): void {
		for (const snapshot of this.ctx.viewSession.getLiveToolOutputSnapshot()) {
			if (this.#calls.has(snapshot.toolCallId)) continue;
			const details = isRecord(snapshot.result?.details) ? snapshot.result.details : undefined;
			const job = isRecord(details?.async) ? details.async : undefined;
			if (job?.state !== "running") continue;
			this.#calls.set(snapshot.toolCallId, {
				id: snapshot.toolCallId,
				name: snapshot.toolName,
				args: snapshot.args,
				intent: snapshot.intent,
				started: true,
				background: true,
			});
		}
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
			});
		}
	}

	#activityRows(width: number): readonly CompactRow[] {
		if (this.ctx.displayMode !== "compact") {
			this.#activityHeightCached = 0;
			return [];
		}
		// The terminal draws the upstream tool frame around these rows; native (Tern)
		// has its own chrome and keeps the full width.
		const frame = this.ctx.shell.native() ? 0 : 4;
		const inset = Math.min(1, Math.max(0, width - 1));
		const contentWidth = width - inset - frame;
		if (contentWidth < 1) {
			this.#activityHeightCached = 0;
			return [];
		}
		// The row painter prepends pad + status glyph + the block's widest tag and then
		// truncates the whole row to the frame's inner width: budget the text below that
		// lead so `truncate(cx.width)` never eats it (the `+N (/jobs)` marker included).
		const textWidth = Math.max(1, contentWidth - rowLead(width));
		const activity = this.ctx.statusLine.activityState();
		const rows: CompactRow[] = [];
		const summary = this.ctx.effectiveHideThinkingBlock ? "" : fitThinkingLine(this.#summary, textWidth);
		if (summary) {
			rows.push({
				tag: "think",
				text: summary,
				tone: "muted",
				detailTone: "text",
				animated: activity.running && !activity.awaiting,
			});
		}
		if (this.#started) rows.push(this.#ompRow(activity));
		if (rows.length === 0) {
			this.#activityHeightCached = 0;
			return [];
		}
		rows.push(...this.#contentRows(textWidth, Math.min(3, 5 - rows.length)));
		this.#activityHeightCached = rows.length + (this.ctx.shell.native() ? 0 : 2);
		return rows.map(row => fitRow(row, textWidth));
	}

	#ompRow(activity: { running: boolean; awaiting: boolean }): CompactRow {
		if (activity.awaiting) {
			return {
				tag: "omp",
				text: "Waiting for your answer",
				tone: "warning",
				detailTone: "text",
				animated: false,
			};
		}
		const maintenance = this.#maintenance();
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
			const target = summary.command ?? summary.file?.path ?? summary.detail;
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
		if (this.ctx.session.isRunActive) {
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

	#wakeJobs(): readonly string[] {
		const session = this.ctx.session;
		if (this.ctx.viewSession !== session || !session.isRunActive || session.isStreaming) return [];
		return session.wakeSources?.jobs ?? [];
	}

	#upsertJob(id: string, item: AsyncJobSnapshotItem | undefined, role: JobGroup["role"], active: boolean): JobGroup {
		const key = `job:${id}`;
		const existing = this.#groups.get(key);
		const state = item ? jobState(item.status) : existing?.kind === "job" ? existing.state : "running";
		const label = item ? jobDisplayLabel(item) : existing?.kind === "job" ? existing.label : id;
		if (existing?.kind === "job") {
			Object.assign(existing, { label, state, role, active, seen: ++this.#groupSeq });
			return existing;
		}
		const group: JobGroup = { kind: "job", id, label, role, state, active, seen: ++this.#groupSeq };
		this.#groups.set(key, group);
		this.#trimGroups();
		return group;
	}

	#upsertTool(preview: CompactToolSnapshot): ToolGroup {
		const key = `tool:${preview.call.toolCallId}`;
		const existing = this.#groups.get(key);
		const previousTexts = existing?.kind === "tool" ? existing.texts : [];
		const texts = retainToolTexts(previousTexts, preview.text);
		if (existing?.kind === "tool") {
			Object.assign(existing, {
				toolName: preview.call.toolName,
				target: preview.target,
				text: preview.text,
				texts,
				state: preview.state,
				active: true,
				seen: ++this.#groupSeq,
			});
			return existing;
		}
		const group: ToolGroup = {
			kind: "tool",
			id: preview.call.toolCallId,
			toolName: preview.call.toolName,
			target: preview.target,
			text: preview.text,
			texts,
			state: preview.state,
			active: true,
			seen: ++this.#groupSeq,
		};
		this.#groups.set(key, group);
		this.#trimGroups();
		return group;
	}

	#trimGroups(): void {
		if (this.#groups.size <= 8) return;
		const inactive = [...this.#groups.entries()]
			.filter(([, group]) => !group.active)
			.sort(([, a], [, b]) => a.seen - b.seen);
		for (const [key] of inactive) {
			if (this.#groups.size <= 8) break;
			this.#groups.delete(key);
		}
	}

	#currentGroups(width: number): readonly ContentGroup[] {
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
		for (const item of running) {
			if (seen.has(item.id)) continue;
			current.push(this.#upsertJob(item.id, item, "bg", true));
			seen.add(item.id);
		}
		for (const group of this.#groups.values()) {
			if (group.kind !== "job" || !group.active || seen.has(group.id)) continue;
			const item = recent.find(job => job.id === group.id);
			if (item) {
				Object.assign(group, {
					label: jobDisplayLabel(item),
					state: jobState(item.status),
					active: false,
					seen: ++this.#groupSeq,
				});
			} else {
				group.active = false;
				if (group.state === "running") group.state = "completed";
			}
		}
		const preview = this.#output.snapshot();
		if (preview) {
			this.#upsertTool(preview);
		} else {
			for (const group of this.#groups.values()) {
				if (group.kind !== "tool" || !group.active) continue;
				group.active = false;
				if (group.state === "running") group.state = "completed";
			}
		}
		const out: ContentGroup[] = [...current];
		if (preview) {
			const group = this.#groups.get(`tool:${preview.call.toolCallId}`);
			if (group?.kind === "tool") out.push(group);
		}
		const frozen = [...this.#groups.values()]
			.filter(
				group =>
					!group.active &&
					!(group.kind === "job" && seen.has(group.id)) &&
					!(group.kind === "tool" && preview?.call.toolCallId === group.id),
			)
			.sort((a, b) => b.seen - a.seen);
		out.push(...frozen);
		return out;
	}

	#contentRows(width: number, max: number): CompactRow[] {
		if (max <= 0) return [];
		const groups = this.#currentGroups(width);
		const planned = groups.flatMap(group =>
			group.kind === "job" ? [this.#jobRow(group)] : this.#toolRows(group, width),
		);
		const rows = planned.slice(0, max);
		const activeJobs = groups.filter(group => group.kind === "job" && group.active).length;
		const shownJobs = rows.filter(row => row.tag === "wait" || row.tag === "bg").length;
		const extra = activeJobs - shownJobs;
		if (extra > 0) {
			const index = rows.findLastIndex(row => row.tag === "wait" || row.tag === "bg");
			if (index >= 0) {
				const suffix = `  +${extra} (/jobs)`;
				const room = Math.max(0, width - visibleWidth(suffix));
				rows[index] = { ...rows[index]!, text: `${truncateToWidth(rows[index]!.text, room)}${suffix}` };
			}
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
				? { icon: "success" as const }
				: group.state === "failed"
					? { icon: "error" as const }
					: group.state === "cancelled"
						? { icon: "pending" as const }
						: {}),
		};
	}

	#toolRows(group: ToolGroup, width: number): CompactRow[] {
		const state = group.state === "completed" ? "done" : group.state;
		const title = [group.toolName, group.target, state].filter(Boolean).join(" · ");
		const rows: CompactRow[] = [
			{
				tag: "tool",
				text: title,
				tone: group.state === "running" ? "accent" : "muted",
				detailTone: group.state === "running" ? "text" : "dim",
				animated: false,
				iconRunning: group.state === "running",
				...(group.state === "completed"
					? { icon: "success" as const }
					: group.state === "failed"
						? { icon: "error" as const }
						: group.state === "cancelled"
							? { icon: "pending" as const }
							: {}),
			},
		];
		let body: string[] = [];
		for (const text of group.texts.length > 0 ? group.texts : group.text ? [group.text] : []) {
			const lines = wrapTextWithAnsi(replaceTabs(text), width).filter(line => line.trim().length > 0);
			if (lines.length > body.length) body = lines;
		}
		for (const line of body.slice(-2)) {
			rows.push({ tag: "", text: line.trimEnd(), tone: "muted", detailTone: "toolOutput", animated: false });
		}
		return rows;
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

	#availableRows(): number {
		const draftLines = this.ctx.composer.text().split("\n", 8).length;
		return Math.max(0, this.ctx.shell.size().rows - 8 - draftLines);
	}

	/** Rows the five-row activity block takes, frame included; the diff gets the rest. */
	#activityHeight(): number {
		return this.ctx.displayMode === "compact" ? this.#activityHeightCached : 0;
	}
}
