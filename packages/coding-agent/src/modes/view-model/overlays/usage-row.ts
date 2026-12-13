import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { assistantUsageIsBilled } from "../../../session/transcript/transcript-render-helpers";
import type { UsageRowProps } from "../../../ui/overlays/panels/usage-row";

/**
 * Prompt→yield wall time for a turn, from pure local timestamps: the user
 * prompt's timestamp to the response's completion time (`completedAt`, stamped
 * by the session at `message_end`). No provider-reported duration is involved —
 * messages persisted before the stamp existed simply have no span.
 * Undefined when either end is unknown (mid-attach or unstamped message).
 */
export function turnElapsedMs(
	turnStartedAt: number | undefined,
	message: { completedAt?: number },
	endedAt = message.completedAt,
): number | undefined {
	if (turnStartedAt === undefined || endedAt === undefined) return undefined;
	const elapsed = endedAt - turnStartedAt;
	return elapsed > 0 ? Math.round(elapsed) : undefined;
}

/** Request metrics for the transcript; only a run-ending reply receives an elapsed duration. */
export function transcriptUsageRow(
	message: AssistantMessage,
	elapsed: number | undefined,
	showTokens: boolean,
): UsageRowProps | undefined {
	if (showTokens && assistantUsageIsBilled(message.usage)) {
		return {
			usage: message.usage,
			durationMs: message.duration,
			ttftMs: message.ttft,
			timestamp: message.timestamp,
			turnElapsedMs: elapsed,
		};
	}
	return elapsed === undefined ? undefined : { turnElapsedMs: elapsed };
}

interface TurnUsageTotals {
	/** Prompt→yield wall time; undefined when either end is unknown or timing is hidden. */
	readonly elapsedMs: number | undefined;
	/**
	 * Prompt tokens: input, cache writes and orchestration input. Cache reads
	 * re-read the context each request, so they stay out (as in the status
	 * line's total).
	 */
	readonly input: number;
	/** Output tokens, orchestration output included. */
	readonly output: number;
	/** Billed cost in dollars. */
	readonly cost: number;
}

/** A finished turn's native footer may show only elapsed time, without token counters or cost. */
export type TurnUsageSummary =
	| TurnUsageTotals
	| { readonly elapsedMs: number; readonly input?: never; readonly output?: never; readonly cost?: never }
	/** Counters and time are both hidden: the footer keeps only its copy control. */
	| {
			readonly elapsedMs?: never;
			readonly input?: never;
			readonly output?: never;
			readonly cost?: never;
	  };

export function visibleTurnUsage(
	total: TurnUsageTotals | undefined,
	elapsedMs: number | undefined,
	showTokens: boolean,
): TurnUsageSummary | undefined {
	if (showTokens && total) return total.elapsedMs === elapsedMs ? total : { ...total, elapsedMs };
	if (elapsedMs !== undefined) return { elapsedMs };
	// A turn ended even when its counters and time are hidden: the row stays as the reply's copy
	// control instead of disappearing with the figures.
	return total ? {} : undefined;
}

/**
 * Sums the requests of a turn. {@link add} returns the turn's summary on the
 * request that yields a reply (any stop but `toolUse`) and starts over.
 */
export class TurnUsageTally {
	#input = 0;
	#output = 0;
	#cost = 0;

	/** Drop a partial turn (a new prompt, a fresh run). */
	reset(): void {
		this.#input = 0;
		this.#output = 0;
		this.#cost = 0;
	}

	add(message: AssistantMessage, turnStartedAt: number | undefined): TurnUsageTotals | undefined {
		const { usage } = message;
		this.#input += usage.input + usage.cacheWrite + (usage.orchestration?.input ?? 0);
		this.#output += usage.output + (usage.orchestration?.output ?? 0);
		this.#cost += usage.cost.total;
		if (message.stopReason === "toolUse") return undefined;
		const summary =
			this.#input + this.#output > 0 || this.#cost > 0
				? {
						elapsedMs: turnElapsedMs(turnStartedAt, message),
						input: this.#input,
						output: this.#output,
						cost: this.#cost,
					}
				: undefined;
		this.reset();
		return summary;
	}
}
