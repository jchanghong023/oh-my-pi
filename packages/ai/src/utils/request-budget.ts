import type { RequestBodyEncoding } from "@oh-my-pi/pi-catalog/compat/request-compression";
import { NonRetryableFetchError } from "@oh-my-pi/pi-utils";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import type { FetchImpl } from "../types";

export const REQUEST_BODY_LIMIT = 100_000;
export const BOUNDED_ATTEMPT = { callerOwnsRetries: true, maxHttpAttempts: 1, codexSseMaxAttempts: 1 } as const;
export const REQUEST_SIZE_EXCEEDED = "--max-context: request body exceeds";

export interface UploadMeasurement {
	bytes: number;
	encoding?: RequestBodyEncoding;
}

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
	/** Compare a tentative summary with the previous projection before committing a send. */
	summaryOf?: UploadMeasurement;
	upload?: UploadMeasurement;
	/** A dispatched append can only be reduced after its accepted prefix. */
	incremental?: boolean;
	/** `<origin> <encoding>` refusals carried over while fitting this logical request. */
	rejectedEncodings?: Set<string>;
	/** Armed after provider admission. Commit only when the selected body or frame fits. */
	beforePromptDispatch?: () => void;
	/** Selected body at handoff, smallest eligible body on overflow, or a lower bound for an unread tail. */
	rejected?: {
		bytes: number;
		incremental: boolean;
		remote?: boolean;
		originalBytes?: number;
		ineffectiveSummary?: true;
	};
}

export function measureUpload(budget: RequestBudget, bytes: number, encoding?: RequestBodyEncoding): void {
	budget.upload = { bytes, encoding };
	const prior = budget.summaryOf;
	if (prior && prior.encoding === encoding && bytes >= prior.bytes) {
		budget.rejected = { bytes, incremental: false, ineffectiveSummary: true };
		throw new NonRetryableFetchError("--max-context: summary did not reduce upload size");
	}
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

/** Bytes fetch sends for a body, or undefined when only reading it would tell. */
export function requestBodyBytes(body: RequestInit["body"]): number | undefined {
	if (typeof body === "string") return Buffer.byteLength(body);
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
}

/** Admit the selected HTTP body before dispatch, including plain retries after an encoding refusal. */
export function limitHttpBody(send: FetchImpl, budget: RequestBudget, codex: boolean) {
	const limit = budget.maxUploadBytes ?? REQUEST_BODY_LIMIT;
	return async (
		input: string | URL | Request,
		init?: RequestInit,
		encoding?: RequestBodyEncoding,
		originalBytes?: number,
	): Promise<Response> => {
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		const body = init?.body;
		let bytes = body instanceof Blob ? body.size : requestBodyBytes(body);
		if (bytes === undefined) {
			if (body == null && !(input instanceof Request && input.body)) return send(input, init);
			// Preserve native serialization (e.g. multipart) without buffering more than the limit.
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const data = await readBoundedBody(request, limit, { signal: request.signal });
			if (data?.truncated) rejectOversize(budget, limit + 1, false);
			input = request;
			init = { ...init, headers: request.headers, body: data?.bytes as Uint8Array<ArrayBuffer> | undefined };
			bytes = data?.bytes.byteLength ?? 0;
		}
		if (codex && budget.attempt !== undefined && (encoding || !budget.upload)) measureUpload(budget, bytes, encoding);
		if (bytes > limit) rejectOversize(budget, bytes, false, originalBytes);
		if (budget.handoffAt !== undefined && bytes >= budget.handoffAt) {
			// A local pause is neither a failed send nor evidence that the body needs trimming.
			budget.rejected = { bytes, incremental: false };
			if (originalBytes !== undefined && originalBytes !== bytes) budget.rejected.originalBytes = originalBytes;
			throw new NonRetryableFetchError(`--max-context: upload reached handoff threshold (${bytes} bytes)`);
		}
		return send(input, init);
	};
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
