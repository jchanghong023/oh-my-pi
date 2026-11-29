import * as path from "node:path";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { LiveToolOutputPreview, LiveToolOutputSnapshot } from "../session/agent-session-handle";
import { mayBeCoveredByFileDiff, toolOutputSource } from "../session/live-tool-output-text";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { formatPathRelativeToCwd } from "../tools/path-utils";
import { wrapTextWithAnsi } from "../utils/text-width";
import { summarizeCompactTool } from "./compact-tool-summary";
import type { InteractiveModeContext } from "./types";

type PreviewState = "running" | "completed" | "failed" | "cancelled";

const STATE_WORD: Record<PreviewState, string> = {
	running: "Running",
	completed: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

const STATE_COLOR: Record<PreviewState, string> = {
	running: "accent",
	completed: "muted",
	failed: "error",
	cancelled: "warning",
};

/** Text the dock may show; the transcript keeps the full result. */
export interface CompactOutputContext {
	readonly displayMode: string;
	readonly viewSession: Pick<InteractiveModeContext["viewSession"], "getLiveToolOutputPreview" | "sessionManager">;
	readonly shell: Pick<InteractiveModeContext["shell"], "size">;
}

function singleLine(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value).replace(/[\r\n]+/g, " "))).trim();
}

/** State of the retained call, from its actual terminal facts. */
function stateOf(call: LiveToolOutputSnapshot): PreviewState {
	if (call.terminalAt === undefined) return "running";
	const details = isRecord(call.result?.details) ? call.result.details : undefined;
	const job = isRecord(details?.async) ? details.async : undefined;
	if (job?.state === "cancelled" || details?.cancelled === true) return "cancelled";
	if (call.result?.isError || job?.state === "failed") return "failed";
	return "completed";
}

/** The latest retained output, with the session's own retention deadline. */
export class CompactToolOutputPreview {
	#timer?: NodeJS.Timeout;
	#deadline?: number;
	#numberedDiff?: { diff: string; rows: Set<string> };

	constructor(
		private readonly ctx: CompactOutputContext,
		private readonly availableRows: () => number = () => 6,
		private readonly coveredDiff?: (toolCallId: string, file: string, width: number) => string | undefined,
		private readonly onChange: () => void = () => {},
	) {}

	clear(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deadline = undefined;
		this.#numberedDiff = undefined;
	}

	/** Repaint hook: read the session source and arm its dismissal timer. */
	reconcile(): void {
		this.#source(this.ctx.shell.size().columns);
	}

	restore(): void {
		this.reconcile();
	}

	#source(width: number): LiveToolOutputPreview | undefined {
		const selected = this.ctx.viewSession.getLiveToolOutputPreview(
			this.coveredDiff ? preview => this.#withoutCoveredOutput(preview.call, preview.text, width) : undefined,
		);
		const deadline = selected?.call.expiresAt;
		this.#arm(deadline);
		return deadline !== undefined && deadline <= Date.now() ? undefined : selected;
	}

	#arm(deadline: number | undefined): void {
		if (deadline === this.#deadline) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deadline = deadline;
		if (deadline === undefined || deadline <= Date.now()) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.onChange();
		}, deadline - Date.now());
		this.#timer.unref?.();
	}

	#withoutCoveredOutput(call: LiveToolOutputSnapshot, output: string, width: number): string {
		if (!this.coveredDiff || call.terminalAt === undefined || !mayBeCoveredByFileDiff(call)) return output;
		const { details, name } = toolOutputSource(call.toolName, call.result, call.args);
		if (!details) return output;

		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		const targets = new Map<string, string>();
		const conflicts =
			name === "write" && Array.isArray(details.conflictChanges) ? details.conflictChanges : undefined;
		const results = conflicts ?? (Array.isArray(details.perFileResults) ? details.perFileResults : [details]);
		for (const result of results) {
			if (!isRecord(result)) continue;
			const file = name === "write" && !conflicts ? result.resolvedPath : result.path;
			if (typeof file !== "string" || !path.isAbsolute(file)) continue;
			const diff = this.coveredDiff(call.toolCallId, file, width);
			if (diff === undefined) continue;
			if (result.op === "delete" ? diff !== "" : !diff || (name !== "write" && !result.diff)) continue;
			targets.set(file, diff);
			targets.set(formatPathRelativeToCwd(file, cwd), diff);
		}
		if (!targets.size) return output;

		const lines: string[] = [];
		let numbered: ReadonlySet<string> | undefined;
		let taggedHeader: string | undefined;
		const patchHeader = "Success. Updated the following files:";
		const patchReceipt = output.startsWith(`${patchHeader}\n`);
		let inWarnings = false;
		for (const line of output.split("\n")) {
			if (patchReceipt && line === patchHeader) {
				taggedHeader = line;
				continue;
			}
			if (line === "Warnings:") inWarnings = true;
			if (!inWarnings) {
				if (patchReceipt && /^[AMD] /u.test(line) && targets.has(line.slice(2))) continue;
				if (line.startsWith("Deleted ") && targets.get(line.slice("Deleted ".length)) === "") continue;
				const target = unwrapHashlineHeaderPath(line);
				if (target !== line) {
					const diff = targets.get(target);
					if (diff) {
						taggedHeader = line;
						numbered = this.#numberedDiffRows(diff);
						continue;
					}
					taggedHeader = undefined;
					numbered = undefined;
				}
				if (name === "write") {
					const receipt = /^Successfully wrote \d+ bytes to (.+)$/u.exec(line);
					if (receipt && targets.has(receipt[1]!)) continue;
				} else if (numbered?.has(line)) {
					continue;
				}
			}
			if (taggedHeader) lines.push(taggedHeader);
			taggedHeader = undefined;
			lines.push(line);
		}
		return lines.join("\n");
	}

	#numberedDiffRows(diff: string): Set<string> {
		if (this.#numberedDiff?.diff === diff) return this.#numberedDiff.rows;
		const rows = new Set<string>();
		let offset = 0;
		for (const line of diff.split("\n")) {
			const match = /^([-+ ])\s*(\d+)\|(.*)$/u.exec(line);
			if (!match) continue;
			const [, marker, n, content] = match;
			rows.add(replaceTabs(line).trimStart());
			if (marker === "-") {
				offset--;
			} else {
				rows.add(`${marker === "+" ? n : Number(n) + offset}:${replaceTabs(content!)}`);
				if (marker === "+") offset++;
			}
		}
		this.#numberedDiff = { diff, rows };
		return rows;
	}

	render(width: number): readonly string[] {
		if (this.ctx.displayMode !== "compact" || width < 1) return [];
		const selected = this.#source(width);
		if (!selected) return [];
		const height = Math.max(0, Math.min(6, Math.floor(this.availableRows())));
		if (height === 0) return [];
		const call = selected.call;
		const state = stateOf(call);
		const theme = currentTheme();
		const info = summarizeCompactTool(call.toolName, call.args, call.intent);
		const target = info.command
			? singleLine(info.command)
			: info.file
				? singleLine(info.file.path)
				: singleLine(info.detail);
		const head = `${STATE_WORD[state]} · ${call.toolName}`;
		const identity = target ? `${head} · ${target}` : head;
		const rows: string[] = [theme.fg(STATE_COLOR[state], truncate(identity, width))];
		if (height > 1) {
			const body = wrapTextWithAnsi(selected.text, width).slice(-(height - 1));
			for (const line of body) rows.push(theme.fg("toolOutput", line));
		}
		return rows;
	}
}
