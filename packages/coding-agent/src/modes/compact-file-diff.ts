import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as path from "node:path";
import { replaceTabs, spaces, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { isUserAuthoredMessage } from "../session/messages";
import type { Operation } from "../tools/details/edit";
import { renderDiff, wrapDiffRow } from "@oh-my-pi/pi-tui/text/diff";
import { shortenPath } from "../utils/render-utils";
import type { InteractiveModeContext } from "./types";

/** A file change reported by a successful tool call in the current turn. */
export interface TurnToolDiff {
	readonly toolCallId: string;
	/** Result path, which is the destination for a rename. */
	readonly path: string;
	readonly diff: string;
	readonly firstChangedLine?: number;
	readonly op?: Operation;
	readonly sourcePath?: string;
	readonly move?: string;
}

/** Display facts the dock reads; the transcript keeps the full tool state. */
export interface CompactDiffContext {
	readonly displayMode: string;
	readonly viewSession: Pick<InteractiveModeContext["viewSession"], "sessionManager">;
	readonly shell: Pick<InteractiveModeContext["shell"], "size" | "focused">;
	readonly composer: Pick<InteractiveModeContext["composer"], "field" | "completing">;
}

function displayPath(cwd: string, file: string): string {
	const relative = path.isAbsolute(file) ? path.relative(cwd, file) : file;
	return replaceTabs(
		sanitizeText(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? shortenPath(file) : relative),
	).replace(/[\r\n]+/g, " ");
}

function fileAction(change: TurnToolDiff): string {
	return change.op === "create" ? "Added" : change.op === "delete" ? "Deleted" : "Edited";
}

function filePathLabel(cwd: string, change: TurnToolDiff): string {
	const origin = displayPath(cwd, change.sourcePath ?? change.path);
	return change.move ? `${origin} → ${displayPath(cwd, change.move)}` : origin;
}

function isToolDiffResultError(result: unknown): boolean {
	return isRecord(result) && result.isError === true;
}

/** A real user turn boundary: typed/`/skill:` prompt, never an agent or synthetic message. */
function isAuthoredPrompt(message: AgentMessage): boolean {
	if (!isUserAuthoredMessage(message)) return false;
	return !(message.role === "user" && (message.attribution === "agent" || message.synthetic === true));
}

/** Editor chrome: its rows can never be retired into terminal history. */
export class CompactFileDiff {
	#turn: TurnToolDiff[] = [];
	#expanded = false;
	#offset = 0;
	#maxOffset = 0;
	#page = 0;
	#cachedTheme?: ResolvedTheme;
	#diffRows = new WeakMap<TurnToolDiff, readonly string[]>();
	#expandedRows?: {
		source: readonly TurnToolDiff[];
		width: number;
		cwd: string;
		theme: ResolvedTheme;
		rows: string[];
	};

	constructor(
		private readonly ctx: CompactDiffContext,
		private readonly availableRows: () => number,
		private readonly onChange: () => void = () => {},
	) {}

	/** Keep only successful file reports of the current turn; never streamed previews. */
	observe(event: AgentSessionEvent): void {
		if (
			event.type === "message_start" &&
			event.message.role === "user" &&
			event.message.attribution !== "agent" &&
			event.message.synthetic !== true
		) {
			this.#turn = [];
			this.#expandedRows = undefined;
			this.close();
			this.onChange();
			return;
		}
		if (event.type !== "tool_execution_end") return;
		if (this.#collectResult(event.toolCallId, event.toolName, event.result, event.isError)) {
			this.#expandedRows = undefined;
			this.onChange();
		}
	}

	/**
	 * Rebuild the current turn's reported changes from the viewed session's real
	 * tool-result messages, so a focus/session restore does not lose them. Never
	 * touches transcript state; only reads since the last authored user prompt.
	 */
	restore(messages: readonly AgentMessage[]): void {
		const previous = this.#turn;
		this.#turn = [];
		let start = -1;
		for (let index = messages.length - 1; index >= 0; index--) {
			if (isAuthoredPrompt(messages[index]!)) {
				start = index;
				break;
			}
		}
		if (start >= 0) {
			for (let index = start; index < messages.length; index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult" || message.isError) continue;
				this.#collectResult(message.toolCallId, message.toolName, message.details, message.isError);
			}
		}
		// Keep live reports that arrived before their result message was recorded.
		// Without an authored turn boundary there is no current turn to merge into.
		if (start >= 0) {
			for (const change of previous) {
				if (
					!this.#turn.some(
						entry =>
							entry.toolCallId === change.toolCallId && entry.path === change.path && entry.move === change.move,
					)
				)
					this.#turn.push(change);
			}
		}
		this.#expandedRows = undefined;
		if (this.#expanded && this.#turn.length === 0) this.close();
		else this.onChange();
	}

	#collectResult(toolCallId: string, toolName: string, result: unknown, isError: boolean | undefined): boolean {
		if (toolName !== "edit" && toolName !== "apply_patch" && toolName !== "write") return false;
		if (isError || isToolDiffResultError(result)) return false;
		const details = isRecord(result) ? (isRecord(result.details) ? result.details : result) : undefined;
		return this.#collectDetails(toolCallId, toolName, details);
	}

	#collectDetails(toolCallId: string, toolName: string, details: unknown): boolean {
		if (!isRecord(details) || details.cancelled === true || details.touchesNoFiles === true) return false;
		if (toolName === "write" && Array.isArray(details.conflictChanges)) {
			let changed = false;
			for (const file of details.conflictChanges) changed = this.#append(toolCallId, file) || changed;
			return changed;
		}
		if (isToolDiffResultError(details)) return false;
		if (toolName === "write") return this.#append(toolCallId, details, details.resolvedPath);
		if (Array.isArray(details.perFileResults)) {
			let changed = false;
			for (const file of details.perFileResults) changed = this.#append(toolCallId, file) || changed;
			return changed;
		}
		return this.#append(toolCallId, details);
	}

	#append(toolCallId: string, file: unknown, resolvedPath?: unknown): boolean {
		if (!isRecord(file) || file.isError === true || file.cancelled === true) return false;
		const filePath = typeof file.path === "string" ? file.path : resolvedPath;
		const { diff, firstChangedLine, op, sourcePath, move } = file;
		if (typeof filePath !== "string" || !filePath || typeof diff !== "string") return false;
		const rename = typeof move === "string" && move ? move : undefined;
		if (!diff && op !== "delete" && !rename) return false;
		const change: TurnToolDiff = {
			toolCallId,
			path: filePath,
			diff,
			firstChangedLine: typeof firstChangedLine === "number" ? firstChangedLine : undefined,
			op: op === "create" || op === "delete" || op === "update" ? op : undefined,
			sourcePath: typeof sourcePath === "string" ? sourcePath : undefined,
			move: rename,
		};
		this.#turn.push(change);
		this.#expandedRows = undefined;
		return true;
	}

	close(): void {
		if (!this.#expanded) return;
		this.#expanded = false;
		this.#offset = 0;
		this.#maxOffset = 0;
		this.onChange();
	}

	/** Whether the current turn reported file changes (no repaint). */
	hasChanges(): boolean {
		return this.#turn.length > 0;
	}

	/** The original diff for a call/path while the user has the Diff open. */
	coveredDiff(toolCallId: string, file: string): string | undefined {
		if (!this.#expanded) return undefined;
		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		return this.#turn.findLast(
			change => change.toolCallId === toolCallId && path.relative(file, path.resolve(cwd, change.path)) === "",
		)?.diff;
	}

	clear(): void {
		const wasExpanded = this.#expanded;
		this.#turn = [];
		this.#expandedRows = undefined;
		this.close();
		if (!wasExpanded) this.onChange();
	}

	sync(): void {
		if (!this.#expanded) return;
		if (this.#turn.length === 0 || this.ctx.shell.size().columns < 2 || this.availableRows() < 2) this.close();
	}

	toggle(): boolean {
		this.sync();
		if (this.#expanded) {
			this.close();
			return true;
		}
		if (
			this.#turn.length === 0 ||
			this.ctx.shell.size().columns < 2 ||
			this.availableRows() < 2 ||
			this.ctx.shell.focused() !== this.ctx.composer.field
		)
			return false;
		this.#expanded = true;
		this.#offset = 0;
		this.onChange();
		return true;
	}

	handleKey(key: string): boolean {
		this.sync();
		if (!this.#expanded || this.ctx.shell.focused() !== this.ctx.composer.field) return false;
		// Let the focused draft navigate or dismiss its completion before scrolling the diff.
		if (this.ctx.composer.completing()) return false;
		if (key === "escape") {
			this.close();
			return true;
		}
		let next: number;
		switch (key) {
			case "home":
				next = 0;
				break;
			case "end":
				next = this.#maxOffset;
				break;
			case "up":
				next = this.#offset - 1;
				break;
			case "down":
				next = this.#offset + 1;
				break;
			case "pageUp":
				next = this.#offset - this.#page;
				break;
			case "pageDown":
				next = this.#offset + this.#page;
				break;
			default:
				return false;
		}
		next = Math.max(0, Math.min(this.#maxOffset, next));
		if (next !== this.#offset) {
			this.#offset = next;
			this.onChange();
		}
		return true;
	}

	#rows(change: TurnToolDiff): readonly string[] {
		const theme = currentTheme();
		if (this.#cachedTheme !== theme) {
			this.#cachedTheme = theme;
			this.#diffRows = new WeakMap();
		}
		let lines = this.#diffRows.get(change);
		if (lines) return lines;
		lines = change.diff ? renderDiff(change.diff, { path: change.path, theme }) : [];
		this.#diffRows.set(change, lines);
		return lines;
	}

	render(width: number): readonly string[] {
		if (this.ctx.displayMode !== "compact") return [];
		const maxRows = width < 1 ? 0 : this.availableRows();
		this.sync();
		if (this.#turn.length === 0 || maxRows < 1) return [];
		const inset = Math.min(1, width - 1);
		const bodyWidth = width - inset;
		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		const theme = currentTheme();
		const left = spaces(inset);
		if (!this.#expanded) {
			const rows: string[] = [];
			for (const change of this.#turn) {
				if (rows.length >= maxRows) break;
				rows.push(
					left + theme.fg("accent", truncate(`${fileAction(change)} ${filePathLabel(cwd, change)}`, bodyWidth)),
				);
			}
			const hidden = this.#turn.length - rows.length;
			if (hidden > 0 && rows.length > 0)
				rows[rows.length - 1] = left + theme.fg("muted", truncate(`+${hidden} more files`, bodyWidth));
			return rows;
		}
		let entry = this.#expandedRows;
		if (
			!entry ||
			entry.source !== this.#turn ||
			entry.width !== bodyWidth ||
			entry.cwd !== cwd ||
			entry.theme !== theme
		) {
			const rows: string[] = [];
			for (const change of this.#turn) {
				rows.push(
					left + theme.fg("accent", truncate(`${fileAction(change)} ${filePathLabel(cwd, change)}`, bodyWidth)),
				);
				for (const line of this.#rows(change)) rows.push(left + wrapDiffRow(line, bodyWidth));
			}
			entry = { source: this.#turn, width: bodyWidth, cwd, theme, rows };
			this.#expandedRows = entry;
		}
		const lines = entry.rows;
		this.#page = Math.min(maxRows, lines.length);
		this.#maxOffset = Math.max(0, lines.length - this.#page);
		this.#offset = Math.min(this.#offset, this.#maxOffset);
		return lines.slice(this.#offset, this.#offset + this.#page);
	}
}
