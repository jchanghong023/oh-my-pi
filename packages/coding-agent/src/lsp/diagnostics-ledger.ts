import type { FileDiagnosticsResult } from "../tools/details/lsp";
import type { ToolSession } from "../tools";
import { getToolConversationState } from "../tools/tool-state";
import { summarizeDiagnosticMessages } from "./utils";

const DIAGNOSTIC_LOCATION_PREFIX_RE = /^.*?:\d+:\d+\s+/;

export function diagnosticIdentity(message: string): string {
	return message.replace(DIAGNOSTIC_LOCATION_PREFIX_RE, "");
}

export class DiagnosticsLedger {
	readonly #seen = new Map<string, Set<string>>();

	reduce(absPath: string, result: FileDiagnosticsResult, remaining = Infinity): FileDiagnosticsResult {
		const previous = this.#seen.get(absPath);
		const currentIdentities = new Set<string>();
		const fresh: string[] = [];

		for (const message of result.messages) {
			const identity = diagnosticIdentity(message);
			// Retain previously shown issues, but don't acknowledge fresh ones
			// beyond the batch's visible prefix. They still count in its summary.
			const seen = previous?.has(identity);
			if (seen || fresh.length < remaining) currentIdentities.add(identity);
			if (!seen) fresh.push(message);
		}

		if (currentIdentities.size === 0) {
			this.#seen.delete(absPath);
		} else {
			this.#seen.set(absPath, currentIdentities);
		}

		if (fresh.length === result.messages.length) {
			return result;
		}

		return {
			...result,
			messages: fresh,
			...summarizeDiagnosticMessages(fresh),
		};
	}
}

export function getDiagnosticsLedger(session: ToolSession): DiagnosticsLedger {
	const state = getToolConversationState(session);
	state.diagnosticsLedger ??= new DiagnosticsLedger();
	return state.diagnosticsLedger;
}
