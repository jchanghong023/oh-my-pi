import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, truncate as truncateToWidth, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import { isSettledJobFrame } from "../../session/transcript/tool-execution";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../session/transcript/thinking-display";
import { wrapTextWithAnsi } from "../../utils/text-width";
import { CompactFileDiff } from "../compact-file-diff";
import { CompactToolOutputPreview } from "../compact-tool-output-preview";
import { type CompactToolSummary, summarizeCompactTool } from "../compact-tool-summary";
import { decodeStreamedToolArgs } from "../controllers/tool-args-reveal";
import type { InteractiveModeContext } from "../types";
import { mountCompactDock, type CompactDockSlot } from "./compact-dock-view";

type ModelStage = "waiting" | "thinking" | "replying" | "tool-arguments";

const MODEL_WORDS: Record<ModelStage, string> = {
	waiting: "waiting",
	thinking: "thinking",
	replying: "replying",
	"tool-arguments": "preparing call",
};

const ACTION_GAP = "  ";

export type CompactActionRow = {
	word: string;
	running: boolean;
	tone: string;
	detail: { text: string; tone: string }[];
};

type ToolCategory = "read" | "exec" | "write" | "call" | "prepare";

const ACTION_WORDS: Record<ToolCategory, string> = {
	read: "Reading",
	exec: "Running",
	write: "Writing",
	call: "Calling",
	prepare: "Preparing call",
};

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

/** Only display facts; the session remains the owner of the full tool state. */
export interface CompactDockContext {
	readonly displayMode: string;
	readonly viewSession: InteractiveModeContext["viewSession"];
	readonly shell: InteractiveModeContext["shell"];
	readonly composer: InteractiveModeContext["composer"];
	readonly effectiveHideThinkingBlock: boolean;
	readonly proseOnlyThinking: boolean;
}

function clean(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value))).replace(/[\r\n]+/g, " ");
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
 * Newest displayable prose row of the streaming thinking block, fitted to
 * `width`. Empty when thinking is hidden, the message carries no thinking, or
 * only placeholder text is left.
 */
export function compactThinkingDetail(
	message: AgentMessage | null | undefined,
	proseOnly: boolean,
	width: number,
	hidden: boolean,
): string {
	if (hidden || width <= 0 || message?.role !== "assistant") return "";
	const block = message.content.findLast(item => item.type === "thinking");
	if (!block) return "";
	const formatted = formatThinkingForDisplay(block.thinking, proseOnly);
	if (!hasDisplayableThinking(block.thinking, formatted)) return "";
	const line = formatted.split("\n").findLast(row => {
		const value = clean(row).trim();
		return !!value && !/^[.…\s]+$/.test(value);
	});
	if (!line) return "";
	const rows = wrapTextWithAnsi(clean(line), width);
	return rows.findLast(row => row.trim() && visibleWidth(row) <= width)?.trim() ?? "";
}

/** Owns the live-only activity, output and diff projections without changing session or transcript facts. */
export class CompactDock {
	readonly #active = signal(false);
	readonly #output: CompactToolOutputPreview;
	readonly #diff: CompactFileDiff;
	readonly #calls = new Map<string, TrackedCall>();
	#stage: ModelStage | null = null;
	#thinkingPreview?: { source: string; width: number; proseOnly: boolean; text: string };
	readonly invalidate: () => void;

	constructor(
		private readonly ctx: CompactDockContext,
		slot: CompactDockSlot,
		private readonly asyncWaitLabel: Accessor<string | undefined> = () => undefined,
	) {
		const invalidate = () => this.invalidate();
		this.#diff = new CompactFileDiff(
			ctx,
			() => Math.min(Math.floor(ctx.shell.size().rows / 3), this.#availableRows()),
			invalidate,
		);
		this.#output = new CompactToolOutputPreview(
			{
				get displayMode() {
					return ctx.displayMode;
				},
				get viewSession() {
					return ctx.viewSession;
				},
				get shell() {
					return ctx.shell;
				},
			},
			() => this.#availableRows() - (this.#diffHasRows() ? 3 : 0),
			(id, file) => this.#diff.coveredDiff(id, file),
			invalidate,
		);
		const repaint = mountCompactDock(
			slot,
			this.#active,
			() => ctx.shell.size().columns,
			width => this.#activityRows(width),
			width => this.#output.render(width),
			width => this.#diff.render(width),
		);
		// Wake-state refreshes arrive only as repaints; this is where a countdown
		// rejected while work was pending gets armed once the dock settles.
		this.invalidate = () => {
			this.#output.reconcile();
			repaint();
		};
	}

	setActive(active: boolean): void {
		if (this.#active.peek() === active) return;
		this.#active.set(active);
		if (active) this.restore();
		else {
			this.#output.clear();
			this.#diff.close();
		}
	}

	observe(event: AgentSessionEvent): void {
		this.#stage = nextModelStage(this.#stage, event);
		this.#trackCalls(event);
		// Diffs stay current for a switch into compact mid-turn. Output comes
		// from the session's retained live facts, so it survives this switch.
		this.#diff.observe(event);
		this.invalidate();
	}

	restore(): void {
		if (!this.#active.peek()) return;
		this.#seedPendingCalls();
		this.#output.restore();
		this.#diff.restore(this.ctx.viewSession.agent.state.messages);
		this.invalidate();
	}

	clear(): void {
		this.#calls.clear();
		this.#stage = null;
		this.#thinkingPreview = undefined;
		this.#output.clear();
		this.#diff.clear();
		this.invalidate();
	}

	handleKey(key: string): boolean {
		return this.#active.peek() && this.#diff.handleKey(key);
	}

	toggleDetails(): boolean {
		return this.#active.peek() && this.#diff.toggle();
	}

	#trackCalls(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				for (const call of this.#calls.values()) if (!call.background) this.#calls.delete(call.id);
				this.#seedPendingCalls();
				this.#stage = event.resumedToolCallIds?.length ? null : "waiting";
				return;
			case "turn_start":
				for (const call of this.#calls.values()) if (!call.background) this.#calls.delete(call.id);
				return;
			case "agent_end":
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

	#diffHasRows(): boolean {
		return this.ctx.displayMode === "compact" && this.#diff.hasChanges();
	}

	#activityRows(width: number): readonly (CompactActionRow | undefined)[] {
		if (this.ctx.displayMode !== "compact") return [];
		const inset = Math.min(1, Math.max(0, width - 1));
		const contentWidth = width - inset;
		if (contentWidth < 1) return [];
		const wait = this.asyncWaitLabel();
		const model = this.#stage ? this.#modelRow(this.#stage, contentWidth) : undefined;
		const agent = wait ? this.#waitRow(wait, contentWidth) : this.#toolRow(contentWidth);
		if (!model && !agent) return [];
		return [model, agent];
	}

	#modelRow(stage: ModelStage, width: number): CompactActionRow {
		const word = truncateToWidth(`Model ${MODEL_WORDS[stage]}`, width);
		const detailWidth = width - visibleWidth(word) - ACTION_GAP.length;
		const text = stage === "thinking" && detailWidth > 0 ? this.#thinkingDetail(detailWidth) : "";
		return {
			word,
			running: false,
			tone: "muted",
			detail: text ? [{ text: truncateToWidth(text, detailWidth), tone: "text" }] : [],
		};
	}

	/** Latest displayable prose of the streaming thinking block, or "" when hidden. */
	#thinkingDetail(width: number): string {
		if (this.ctx.effectiveHideThinkingBlock) {
			this.#thinkingPreview = undefined;
			return "";
		}
		const message = this.ctx.viewSession.agent.state.streamMessage;
		const proseOnly = this.ctx.proseOnlyThinking;
		const source =
			message?.role === "assistant"
				? message.content.findLast(item => item.type === "thinking")?.thinking
				: undefined;
		const cached = this.#thinkingPreview;
		if (cached && cached.source === source && cached.width === width && cached.proseOnly === proseOnly)
			return cached.text;
		const text = compactThinkingDetail(message, proseOnly, width, this.ctx.effectiveHideThinkingBlock);
		this.#thinkingPreview = { source: source ?? "", width, proseOnly, text };
		return text;
	}

	#waitRow(label: string, width: number): CompactActionRow {
		return {
			word: truncateToWidth(`Agent: ${clean(label)}`, width),
			running: true,
			tone: "muted",
			detail: [],
		};
	}

	#currentCall(): { call: TrackedCall; running: number } | undefined {
		let prepared: TrackedCall | undefined;
		let running = 0;
		for (const call of this.#calls.values()) {
			if (call.started) running++;
			else prepared ??= call;
		}
		for (const call of this.#calls.values()) if (call.started) return { call, running };
		return prepared ? { call: prepared, running } : undefined;
	}

	#toolRow(width: number): CompactActionRow | undefined {
		const current = this.#currentCall();
		if (!current) return undefined;
		const { call, running } = current;
		const summary = summarizeCompactTool(call.name, call.args, call.intent);
		const category = categoryOf(call.name, summary, call.started);
		const word = truncateToWidth(`Agent: ${ACTION_WORDS[category]}`, width);
		const extra = running > 1 ? ` +${running - 1}` : "";
		const extraWidth = visibleWidth(extra);
		const detailWidth = Math.max(0, width - visibleWidth(word) - ACTION_GAP.length - (running > 1 ? extraWidth : 0));
		const detail: CompactActionRow["detail"] = [];
		if (detailWidth > 0) {
			const target = call.started
				? (summary.command ?? summary.file?.path ?? summary.detail)
				: [call.name, summary.command ?? summary.file?.path ?? summary.detail].filter(Boolean).join(" ");
			const value = truncateToWidth(clean(target), detailWidth);
			if (value)
				detail.push({
					text: value,
					tone: call.started ? (category === "call" ? "text" : "dim") : "dim",
				});
		}
		if (extra && width - visibleWidth(word) >= ACTION_GAP.length + extraWidth)
			detail.push({ text: extra, tone: "muted" });
		return {
			word,
			running: call.started,
			tone: call.started ? (category === "call" ? "accent" : "muted") : "muted",
			detail,
		};
	}

	#availableRows(): number {
		const draftLines = this.ctx.composer.text().split("\n", 8).length;
		return Math.max(0, this.ctx.shell.size().rows - 8 - draftLines);
	}
}
