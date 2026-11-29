import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { LiveToolOutputPreview, LiveToolOutputSnapshot } from "../session/agent-session-handle";
import { summarizeCompactTool } from "./compact-tool-summary";
import type { InteractiveModeContext } from "./types";

/** The retained call's display state, from its actual terminal facts. */
export type CompactPreviewState = "running" | "completed" | "failed" | "cancelled";

/** One retained tool call as the compact content rows consume it. */
export interface CompactToolSnapshot {
	readonly call: LiveToolOutputSnapshot;
	readonly text: string;
	readonly state: CompactPreviewState;
	/** One-line call identity: the command, file or detail. */
	readonly target: string;
}

/** Text the dock may show; the transcript keeps the full result. */
export interface CompactOutputContext {
	readonly viewSession: Pick<InteractiveModeContext["viewSession"], "getLiveToolOutputPreview">;
	readonly shell: Pick<InteractiveModeContext["shell"], "size">;
}

function singleLine(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value).replace(/[\r\n]+/g, " "))).trim();
}

/** State of the retained call, from its actual terminal facts. */
function stateOf(call: LiveToolOutputSnapshot): CompactPreviewState {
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

	constructor(
		private readonly ctx: CompactOutputContext,
		private readonly onChange: () => void = () => {},
	) {}

	clear(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deadline = undefined;
	}

	/** Repaint hook: read the session source and arm its dismissal timer. */
	reconcile(): void {
		this.#source();
	}

	restore(): void {
		this.reconcile();
	}

	/** The call the compact content rows should show, or undefined once the session dropped it. */
	snapshot(): CompactToolSnapshot | undefined {
		const selected = this.#source();
		if (!selected) return undefined;
		const call = selected.call;
		const info = summarizeCompactTool(call.toolName, call.args, call.intent);
		const target = info.command
			? singleLine(info.command)
			: info.file
				? singleLine(info.file.path)
				: singleLine(info.detail);
		return { call, text: selected.text, state: stateOf(call), target };
	}

	#source(): LiveToolOutputPreview | undefined {
		const selected = this.ctx.viewSession.getLiveToolOutputPreview();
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
}
