import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { wrapTextWithAnsi } from "../utils/text-width";
import { summarizeCompactTool } from "./compact-tool-summary";

type PreviewState = "running" | "completed" | "failed";

const STATE_WORD: Record<PreviewState, string> = {
	running: "Running",
	completed: "Done",
	failed: "Failed",
};

const STATE_COLOR: Record<PreviewState, string> = {
	running: "accent",
	completed: "muted",
	failed: "error",
};

/** Text the dock may show; the transcript keeps the full result. */
export interface CompactOutputContext {
	readonly displayMode: string;
	/** The whole task and the dock's own activity have stopped. */
	readonly settled: () => boolean;
}

type PreviewCall = {
	readonly id: string;
	/** Dispatch order; newer calls win once they have text. */
	readonly order: number;
	name: string;
	args: unknown;
	intent?: string;
	output: string;
	state: PreviewState;
	/** Armed only once everything stopped; undefined while activity continues. */
	expiresAt?: number;
};

function singleLine(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value).replace(/[\r\n]+/g, " "))).trim();
}

/** Plain textual content of a tool result, never metadata or diff bodies. */
function resultText(result: unknown): string {
	if (!isRecord(result) || !Array.isArray(result.content)) return "";
	const parts: string[] = [];
	for (const item of result.content) {
		if (isRecord(item) && item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

function stateOf(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): PreviewState {
	const result = event.result;
	if (event.isError || (isRecord(result) && result.isError === true)) return "failed";
	return "completed";
}

/** The latest dispatched call with textual output, projected from real execution events. */
export class CompactToolOutputPreview {
	/**
	 * Newest first is not required: only the newest textual candidate can show.
	 * Older textual candidates stay as fallbacks until a newer one produces text.
	 */
	#candidates: PreviewCall[] = [];
	#order = 0;
	#timer?: NodeJS.Timeout;
	#deferred?: NodeJS.Timeout;

	constructor(
		private readonly ctx: CompactOutputContext,
		private readonly availableRows: () => number = () => 6,
		private readonly onChange: () => void = () => {},
	) {}

	clear(): void {
		clearTimeout(this.#timer);
		clearTimeout(this.#deferred);
		this.#timer = undefined;
		this.#deferred = undefined;
		this.#candidates = [];
		this.#order = 0;
	}

	observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start": {
				const winner = this.#winner();
				// Real activity resumed: stop counting down. An expired source from
				// an older run must not come back.
				if (winner?.expiresAt !== undefined && winner.expiresAt <= Date.now()) this.clear();
				else this.#stopExpiry();
				this.onChange();
				return;
			}
			case "turn_start":
			case "agent_pause":
			case "auto_compaction_start":
			case "manual_compaction_start":
				this.#stopExpiry();
				this.onChange();
				return;
			case "auto_compaction_end":
			case "manual_compaction_end":
				this.#scheduleExpiry();
				// The maintenance barrier may drop just after this event; one
				// deferred re-check avoids a resident poll or a second timer.
				this.#deferReconcile();
				return;
			case "agent_end":
				this.#scheduleExpiry();
				return;
			case "tool_execution_start": {
				this.#stopExpiry();
				const existing = this.#find(event.toolCallId);
				if (existing) {
					existing.name = event.toolName;
					existing.args = event.args;
					existing.intent = event.intent ?? existing.intent;
					existing.state = "running";
				} else {
					this.#candidates.push({
						id: event.toolCallId,
						order: this.#order++,
						name: event.toolName,
						args: event.args,
						intent: event.intent,
						output: "",
						state: "running",
					});
				}
				this.onChange();
				return;
			}
			case "tool_execution_update": {
				// Dispatch order is fixed by the start event; a late update must not
				// invent a newer order when its start predates the dock.
				const call = this.#find(event.toolCallId);
				this.#stopExpiry();
				if (!call) return;
				call.args = event.args;
				const text = resultText(event.partialResult);
				if (text) this.#withText(call, text, "running");
				this.onChange();
				return;
			}
			case "tool_execution_end": {
				const call = this.#find(event.toolCallId);
				if (!call) return;
				// `tool_execution_end` carries no args; keep the dispatch-time args.
				const text = resultText(event.result);
				if (!text) {
					// A final empty result does not erase text already streamed.
					if (call.output) call.state = stateOf(event);
					else this.#remove(call);
					this.onChange();
					return;
				}
				this.#withText(call, text, stateOf(event));
				this.onChange();
				return;
			}
			default:
				return;
		}
	}

	/** Recover the running call when the dock attaches mid-tool. */
	restore(updates: readonly Extract<AgentSessionEvent, { type: "tool_execution_update" }>[]): void {
		if (this.#candidates.length > 0) return;
		for (let index = updates.length - 1; index >= 0; index--) {
			const event = updates[index]!;
			const text = resultText(event.partialResult);
			if (!text) continue;
			const call = this.#add(event.toolCallId, event.toolName, event.args);
			this.#withText(call, text, "running");
			this.onChange();
			return;
		}
	}

	/**
	 * Wake/reconcile entry for the dock's repaint hook: arm the one retention
	 * timer when settling happened without an event (a wake source cleared).
	 * Never resets an armed or already-expired countdown.
	 */
	reconcile(): void {
		const winner = this.#winner();
		if (!winner || winner.expiresAt !== undefined || !this.ctx.settled()) return;
		this.#armExpiry(winner);
	}

	#find(id: string): PreviewCall | undefined {
		for (let index = this.#candidates.length - 1; index >= 0; index--) {
			if (this.#candidates[index]!.id === id) return this.#candidates[index];
		}
		return undefined;
	}

	#add(id: string, name: string, args: unknown, intent?: string): PreviewCall {
		const call: PreviewCall = { id, order: this.#order++, name, args, intent, output: "", state: "running" };
		this.#candidates.push(call);
		return call;
	}

	#remove(call: PreviewCall): void {
		this.#candidates = this.#candidates.filter(entry => entry !== call);
	}

	/** Record text and drop candidates older than this winner; newer empty ones stay. */
	#withText(call: PreviewCall, text: string, state: PreviewState): void {
		call.output = text;
		call.state = state;
		// New text is fresh activity, not a revival of an elapsed countdown.
		call.expiresAt = undefined;
		this.#candidates = this.#candidates.filter(entry => entry.order >= call.order);
	}

	#winner(): PreviewCall | undefined {
		for (let index = this.#candidates.length - 1; index >= 0; index--) {
			const call = this.#candidates[index]!;
			if (call.output) return call;
		}
		return undefined;
	}

	#visible(): PreviewCall | undefined {
		const winner = this.#winner();
		if (!winner) return undefined;
		// An expired newest source blocks older ones: Output never goes backwards.
		return winner.expiresAt !== undefined && winner.expiresAt <= Date.now() ? undefined : winner;
	}

	#stopExpiry(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const now = Date.now();
		// Clear a live countdown; an already-expired source stays hidden.
		for (const call of this.#candidates) {
			if (call.expiresAt !== undefined && call.expiresAt > now) call.expiresAt = undefined;
		}
	}

	/** Keep the last output briefly once the whole run and the dock activity stop. */
	#scheduleExpiry(): void {
		const winner = this.#winner();
		if (!winner) return;
		// Never revive a source whose retention already elapsed.
		if (winner.expiresAt !== undefined && winner.expiresAt <= Date.now()) return;
		if (!this.ctx.settled()) {
			this.#stopExpiry();
			return;
		}
		this.#stopExpiry();
		this.#armExpiry(winner);
	}

	#armExpiry(call: PreviewCall): void {
		call.expiresAt = Date.now() + 3_000;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (this.#candidates.includes(call)) this.onChange();
		}, 3_000);
		this.#timer.unref?.();
	}

	#deferReconcile(): void {
		if (this.#deferred) return;
		this.#deferred = setTimeout(() => {
			this.#deferred = undefined;
			this.reconcile();
		}, 0);
		this.#deferred.unref?.();
	}

	render(width: number): readonly string[] {
		if (this.ctx.displayMode !== "compact" || width < 1) return [];
		const call = this.#visible();
		if (!call) return [];
		const height = Math.max(0, Math.min(6, Math.floor(this.availableRows())));
		if (height === 0) return [];
		const theme = currentTheme();
		const info = summarizeCompactTool(call.name, call.args, call.intent);
		const word = STATE_WORD[call.state];
		const target = info.command
			? singleLine(info.command)
			: info.file
				? singleLine(info.file.path)
				: singleLine(info.detail);
		const head = `${word} · ${call.name}`;
		const identity = target ? `${head} · ${target}` : head;
		const rows: string[] = [theme.fg(STATE_COLOR[call.state], truncate(identity, width))];
		if (height > 1) {
			const body = wrapTextWithAnsi(call.output, width).slice(-(height - 1));
			for (const line of body) rows.push(theme.fg("toolOutput", line));
		}
		return rows;
	}
}
