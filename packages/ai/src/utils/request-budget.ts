import { NonRetryableFetchError } from "@oh-my-pi/pi-utils";

export const REQUEST_BODY_LIMIT = 100_000;
export const REQUEST_SIZE_EXCEEDED = "--max-context: request body exceeds";

export interface RequestBudget {
	httpOnly: boolean;
	/** Armed after provider admission. Commit only when the selected body or frame fits. */
	beforePromptDispatch?: () => void;
	/** For an unread streaming tail, `bytes` is the minimum known size. */
	rejected?: { bytes: number; incremental: boolean; remote?: boolean };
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

export function rejectOversize(budget: RequestBudget, bytes: number, incremental: boolean): never {
	budget.rejected = { bytes, incremental };
	throw new NonRetryableFetchError(`${REQUEST_SIZE_EXCEEDED} ${REQUEST_BODY_LIMIT} bytes (${bytes} bytes)`);
}
