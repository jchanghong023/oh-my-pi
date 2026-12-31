/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the event controller mounts for session events (recap, usage row). */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type JSXNode, read } from "@oh-my-pi/pi-tui";
import { assistantUsageIsBilled } from "../../session/transcript/transcript-render-helpers";
import type { TranscriptBlock } from "../../ui/shell";
import type { AssistantView } from "../types";
import type { ReplayTarget } from "../utils/ui-helpers";
import { UsageRow, type UsageRowProps, usageMetrics } from "../../ui/overlays/panels/usage-row";
import { Recap } from "../../ui/transcript/messages/notices";
import { type RequestUsage, requestUsage, TurnUsageTally, type UsageItem } from "../view-model/overlays/usage-row";

const usageInputs = Symbol("transcript.usageInputs");
const DELTA_ONLY: ReadonlySet<UsageItem> = new Set(["request.delta"]);

interface UsageBlock extends TranscriptBlock {
	[usageInputs]?: UsageRowProps;
}

/** Present a row fully described by a scalar key, keeping an identical parked row during repair. */
export function presentKeyedRow(host: Pick<ReplayTarget, "present" | "shell">, key: string, draw: () => JSXNode): void {
	const transcript = host.shell.transcript;
	if (transcript.reuse(key, () => true)) return;
	const block = host.present(draw);
	transcript.remember(block, () => key);
}

/** A length stop is provisional until the next assistant continues it or the turn closes. */
export class TranscriptUsage extends TurnUsageTally {
	#truncated?: {
		message: AssistantMessage;
		footer: AssistantView["turnUsage"] | undefined;
		items: ReadonlySet<UsageItem>;
	};

	get pendingContinuation(): boolean {
		return this.#truncated !== undefined;
	}

	override reset(): void {
		this.#truncated = undefined;
		super.reset();
	}

	record(
		message: AssistantMessage,
		footer: AssistantView["turnUsage"] | undefined,
		items: ReadonlySet<UsageItem>,
	): RequestUsage | undefined {
		if (message.stopReason === "length" && !message.content.some(block => block.type === "toolCall")) {
			this.#truncated = { message, footer, items };
			footer?.set(undefined);
			return undefined;
		}
		return this.#finish(message, footer, items, false);
	}

	/** Same boundary in the event stream and recorded history; reminders do not end a turn. */
	settle(next?: AgentMessage): RequestUsage | undefined {
		if (!this.#truncated || (next && next.role !== "assistant" && !TranscriptUsage.prompt(next))) return;
		const { message, footer, items } = this.#truncated;
		this.#truncated = undefined;
		return this.#finish(message, footer, items, next?.role === "assistant");
	}

	#finish(
		message: AssistantMessage,
		footer: AssistantView["turnUsage"] | undefined,
		items: ReadonlySet<UsageItem>,
		continued: boolean,
	): RequestUsage | undefined {
		const summary = this.add(message, continued);
		footer?.set(summary);

		// Only replies carry Δ; unbilled replies have no other request metrics.
		const stop = message.stopReason;
		const reply = !continued && stop !== "toolUse" && stop !== "error" && stop !== "aborted";
		let selected = items;
		if (!assistantUsageIsBilled(message.usage)) {
			if (!reply || !items.has("request.delta")) return undefined;
			selected = DELTA_ONLY;
		} else if (!reply && items.has("request.delta")) {
			const metrics = new Set(items);
			metrics.delete("request.delta");
			selected = metrics;
		}
		const request = requestUsage(message, this.startedAt, selected);
		return request && usageMetrics(request).length > 0 ? request : undefined;
	}
}

/** Mount or retain a usage row. A late step caption changes only the row recording that particular request. */
export function presentUsageRow(host: Pick<ReplayTarget, "present" | "shell">, props: UsageRowProps): void {
	const key = `usage:${props.timestamp ?? ""}`;
	const transcript = host.shell.transcript;
	const same = (block: UsageBlock) => {
		const old = block[usageInputs];
		return (
			old !== undefined &&
			old.durationMs === props.durationMs &&
			old.ttftMs === props.ttftMs &&
			old.turnElapsedMs === props.turnElapsedMs &&
			read(old.summary) === read(props.summary) &&
			Bun.deepEquals(old.usage, props.usage)
		);
	};
	if (transcript.reuse(key, same)) return;
	const block: UsageBlock = host.present(() => (
		<col>
			<UsageRow {...props} />
		</col>
	));
	block[usageInputs] = props;
	transcript.remember(block, () => key);
}

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}
