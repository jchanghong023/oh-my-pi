import { NonRetryableFetchError } from "@oh-my-pi/pi-utils";

export const REQUEST_BODY_LIMIT = 100_000;
export const BOUNDED_ATTEMPT = { callerOwnsRetries: true, maxHttpAttempts: 1, codexSseMaxAttempts: 1 } as const;
export const REQUEST_SIZE_EXCEEDED = "--max-context: request body exceeds";

export interface RequestBudget {
	httpOnly: boolean;
	/** Previous failed sends of this unfinished conversation request, excluding local fitting passes. */
	attempt?: number;
	/** The socket failed after sending. The next caller-owned attempt should use HTTP. */
	retryOverHttp?: boolean;
	/** A dispatched append can only be reduced after its accepted prefix. */
	incremental?: boolean;
	/** `<origin> <encoding>` refusals carried over while fitting this logical request. */
	rejectedEncodings?: Set<string>;
	/** Armed after provider admission. Commit only when the selected body or frame fits. */
	beforePromptDispatch?: () => void;
	/** Size of the smallest eligible body for a local refusal, or a lower bound for an unread streaming tail. */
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

export function rejectOversize(
	budget: RequestBudget,
	bytes: number,
	incremental: boolean,
	originalBytes = bytes,
): never {
	budget.rejected = { bytes, incremental };
	if (originalBytes !== bytes) budget.rejected.originalBytes = originalBytes;
	throw new NonRetryableFetchError(`${REQUEST_SIZE_EXCEEDED} ${REQUEST_BODY_LIMIT} bytes (${bytes} bytes)`);
}
