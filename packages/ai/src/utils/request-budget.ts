import { NonRetryableFetchError } from "@oh-my-pi/pi-utils";

export const REQUEST_BODY_LIMIT = 100_000;
export const BOUNDED_ATTEMPT = { callerOwnsRetries: true, maxHttpAttempts: 1, codexSseMaxAttempts: 1 } as const;
export const REQUEST_SIZE_EXCEEDED = "--max-context: request body exceeds";

export interface RequestBudget {
	httpOnly: boolean;
	/** Per-launch HTTP body cap in bytes. Unspecified budgets use REQUEST_BODY_LIMIT. */
	maxUploadBytes?: number;
	/** An independent Codex summary endpoint uses bounded compression but not the conversation gateway's byte limits. */
	independentGateway?: true;
	/** Pause before dispatch at this many HTTP body bytes until the caller has considered handoff. */
	handoffAt?: number;
	/** Previous failed sends of this unfinished conversation request, excluding local fitting passes. */
	attempt?: number;
	/** A dispatched append can only be reduced after its accepted prefix. */
	incremental?: boolean;
	/** `<origin> <encoding>` refusals carried over while fitting this logical request. */
	rejectedEncodings?: Set<string>;
	/** Armed after provider admission. Commit only when the selected body or frame fits. */
	beforePromptDispatch?: () => void;
	/** Selected body at handoff, smallest eligible body on overflow, or a lower bound for an unread tail. */
	rejected?: { bytes: number; incremental: boolean; remote?: boolean; originalBytes?: number };
}

export function dispatchBudgetedPrompt(budget: RequestBudget, incremental = false): void {
	budget.incremental = incremental;
	if (!budget.beforePromptDispatch) return;
	budget.beforePromptDispatch();
	budget.beforePromptDispatch = undefined;
}

/** A gateway rejected a dispatched request; its effective limit cannot be inferred from the original byte count. */
export function recordSizeRefusal(budget: RequestBudget, bytes: number, incremental: boolean): void {
	budget.rejected = { bytes, incremental, remote: true };
}

/** A local pause is neither a failed send nor evidence that the body needs trimming. */
export function checkUploadHandoff(budget: RequestBudget, bytes: number, originalBytes = bytes): void {
	if (budget.handoffAt === undefined || bytes < budget.handoffAt) return;
	budget.rejected = { bytes, incremental: false };
	if (originalBytes !== bytes) budget.rejected.originalBytes = originalBytes;
	throw new NonRetryableFetchError(`--max-context: upload reached handoff threshold (${bytes} bytes)`);
}

export function rejectOversize(
	budget: RequestBudget,
	bytes: number,
	incremental: boolean,
	originalBytes = bytes,
): never {
	budget.rejected = { bytes, incremental };
	if (originalBytes !== bytes) budget.rejected.originalBytes = originalBytes;
	throw new NonRetryableFetchError(
		`${REQUEST_SIZE_EXCEEDED} ${budget.maxUploadBytes ?? REQUEST_BODY_LIMIT} bytes (${bytes} bytes)`,
	);
}
