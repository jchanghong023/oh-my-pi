import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as path from "node:path";
import { UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { isUserAuthoredMessage } from "../session/messages";
import { diffStats, type Operation } from "../tools/details/edit";
import type { EditBodyPart, EditCard, EditTerm } from "../ui/tools/edit";
import "../ui/styles/tools/block";
import "../ui/styles/tools/edit";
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
	/** Effective `tui.hyperlinks` (the setting, else the terminal capability). */
	readonly hyperlinks: () => boolean;
}

function displayPath(cwd: string, file: string): string {
	const relative = path.isAbsolute(file) ? path.relative(cwd, file) : file;
	return replaceTabs(
		sanitizeText(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? shortenPath(file) : relative),
	).replace(/[\r\n]+/g, " ");
}

function operationTitle(op: Operation | undefined): string {
	return op === "create" ? "Create" : op === "delete" ? "Delete" : "Edit";
}

function isToolDiffResultError(result: unknown): boolean {
	return isRecord(result) && result.isError === true;
}

/** A real user turn boundary: typed/`/skill:` prompt, never an agent or synthetic message. */
function isAuthoredPrompt(message: AgentMessage): boolean {
	if (!isUserAuthoredMessage(message)) return false;
	return !(message.role === "user" && (message.attribution === "agent" || message.synthetic === true));
}

/**
 * Editor chrome: its rows can never be retired into terminal history. The turn's
 * diffs are live content: the upstream edit cards (`Edit: <path> [+N/-M]`, numbered
 * gutter rows, inline delete/move cards) are drawn by default, trimmed to the dock's
 * rows; `Ctrl+O` shows the whole cards scrollable, Esc folds them back.
 */
export class CompactFileDiff {
	#turn: TurnToolDiff[] = [];
	#expanded = false;
	#offset = 0;
	#maxOffset = 0;
	#page = 0;
	#cards = new WeakMap<
		TurnToolDiff,
		{
			width: number;
			expanded: boolean;
			cwd: string;
			theme: ResolvedTheme;
			hyperlinks: boolean;
			rows: readonly string[];
		}
	>();

	constructor(
		private readonly ctx: CompactDiffContext,
		private readonly availableRows: () => number,
		private readonly onChange: () => void = () => {},
	) {}

	/** Keep only successful file reports of the current turn; never streamed previews. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && isAuthoredPrompt(event.message)) {
			this.#turn = [];
			this.#expanded = false;
			this.#offset = 0;
			this.#maxOffset = 0;
			this.#cards = new WeakMap();
			this.onChange();
			return;
		}
		if (event.type !== "tool_execution_end") return;
		if (this.#collectResult(event.toolCallId, event.toolName, event.result, event.isError)) this.onChange();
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
		// The card preview is the default live view; only Esc/Ctrl+O changes that.
		this.#expanded = false;
		this.#offset = 0;
		this.#maxOffset = 0;
		this.#cards = new WeakMap();
		this.onChange();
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
		return true;
	}

	close(): void {
		if (!this.#expanded) return;
		this.#expanded = false;
		this.#offset = 0;
		this.#maxOffset = 0;
		this.onChange();
	}

	clear(): void {
		this.#turn = [];
		this.#expanded = false;
		this.#offset = 0;
		this.#maxOffset = 0;
		this.#cards = new WeakMap();
		this.onChange();
	}

	toggle(): boolean {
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
		if (!this.#expanded || this.#turn.length === 0 || this.ctx.shell.focused() !== this.ctx.composer.field)
			return false;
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

	/** One upstream edit card per file; inline for a delete or a pure rename. */
	#editCard(change: TurnToolDiff, cwd: string): EditCard {
		const origin = change.sourcePath ?? change.path;
		const inline = !change.diff || change.op === "delete";
		const body: EditBodyPart[] = inline ? [] : [{ k: "diff", diff: change.diff, path: origin }];
		return {
			kind: inline ? "inline" : "card",
			// Upstream titles an inline file row `Move` unless the file is deleted.
			title: inline ? (change.op === "delete" ? "Delete" : "Move") : operationTitle(change.op),
			path: displayPath(cwd, origin),
			rename: change.move ? displayPath(cwd, change.move) : undefined,
			link: {
				path: path.resolve(cwd, origin),
				rename: change.move ? path.resolve(cwd, change.move) : undefined,
				line: change.firstChangedLine,
			},
			icon: change.op === "delete" ? "delete" : change.move ? "move" : "edit",
			stats: diffStats(change.diff),
			phase: "success",
			body,
		};
	}

	/** One file's card rows, hydrated from the upstream look; never reformatted. */
	#cardRows(change: TurnToolDiff, width: number, expanded: boolean): readonly string[] {
		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		const theme = currentTheme();
		const hyperlinks = this.ctx.hyperlinks();
		const cached = this.#cards.get(change);
		if (
			cached?.width === width &&
			cached.expanded === expanded &&
			cached.cwd === cwd &&
			cached.theme === theme &&
			cached.hyperlinks === hyperlinks
		)
			return cached.rows;
		const node = new UiNode("tool", {
			role: "omp.tool.edit",
			name: "edit",
			status: "done",
			term: {
				look: "edit",
				margin: false,
				expanded,
				edit: { cards: [this.#editCard(change, cwd)] } satisfies EditTerm,
			},
		});
		const rows = renderBlock(node, width, { env: staticEnvironment(theme, { hyperlinks }) }).rows;
		this.#cards.set(change, { width, expanded, cwd, theme, hyperlinks, rows });
		return rows;
	}

	render(width: number): readonly string[] {
		if (this.ctx.displayMode !== "compact") return [];
		const maxRows = width < 1 ? 0 : this.availableRows();
		if (this.#turn.length === 0 || maxRows < 1) return [];
		const bodyWidth = Math.max(1, width);
		const theme = currentTheme();
		if (!this.#expanded) {
			const rows: string[] = [];
			let hidden = 0;
			for (let index = 0; index < this.#turn.length; index++) {
				const card = this.#cardRows(this.#turn[index]!, bodyWidth, false);
				const gap = rows.length > 0 ? 1 : 0;
				// Files after this one still need their "+N more files" row: reserve it
				// before a card, so an exactly filled budget cannot slice the marker away.
				const reserve = index < this.#turn.length - 1 ? 1 : 0;
				if (rows.length + gap + card.length > maxRows - reserve) {
					hidden = this.#turn.length - index;
					break;
				}
				if (gap > 0) rows.push("");
				rows.push(...card);
			}
			if (hidden > 0) {
				if (rows.length === 0) {
					// Even the first card does not fit: show its head/top rows and count the
					// other files, so a tall first file cannot hide them without a marker.
					const first = this.#cardRows(this.#turn[0]!, bodyWidth, false);
					const others = this.#turn.length - 1;
					if (others > 0 && maxRows >= 2)
						return [
							...first.slice(0, maxRows - 2),
							theme.fg("dim", "…"),
							theme.fg("muted", `+${others} more file${others === 1 ? "" : "s"}`),
						];
					return [...first.slice(0, Math.max(0, maxRows - 1)), theme.fg("dim", "…")];
				}
				rows.push(theme.fg("muted", `+${hidden} more file${hidden === 1 ? "" : "s"}`));
			}
			return rows.slice(0, maxRows);
		}
		const rows: string[] = [];
		for (const change of this.#turn) {
			if (rows.length > 0) rows.push("");
			rows.push(...this.#cardRows(change, bodyWidth, true));
		}
		this.#page = Math.min(maxRows, rows.length);
		this.#maxOffset = Math.max(0, rows.length - this.#page);
		this.#offset = Math.min(this.#offset, this.#maxOffset);
		return rows.slice(this.#offset, this.#offset + this.#page);
	}
}
