import { NonRetryableFetchError } from "@oh-my-pi/pi-utils";

export const REQUEST_BODY_LIMIT = 100_000;
export const REQUEST_SIZE_EXCEEDED = "--max-context: request body exceeds";

export interface RequestBudget {
	httpOnly: boolean;
	/** `<origin> <encoding>` refusals carried over while fitting this logical request. */
	rejectedEncodings?: Set<string>;
	/** Armed after provider admission. Commit only when the selected body or frame fits. */
	beforePromptDispatch?: () => void;
	/** Size of the smallest eligible body for a local refusal, or a lower bound for an unread streaming tail. */
	rejected?: { bytes: number; incremental: boolean; remote?: boolean; originalBytes?: number };
}

export function dispatchBudgetedPrompt(budget: RequestBudget): void {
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
