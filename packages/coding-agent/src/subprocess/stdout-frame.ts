import { deserialize, serialize } from "bun:jsc";

/**
 * One message per line on a worker subprocess's stdout.
 *
 * JS-eval output frames must survive a hard kill: `process.send` queues in the
 * child's runtime and is lost when the parent SIGKILLs an aborted cell, while a
 * pipe write is already in the kernel buffer. The leading newline ends any
 * unterminated raw/native stdout before the frame prefix.
 *
 * Two line formats share the channel. Control frames (`ready`, `init-failed`,
 * `text`, `display`, `log`, `closed`) are JSON after the prefix. Frames that
 * carry a cell-supplied payload (`tool-call.args`, `result.value`) use a second
 * prefix and a base64 `bun:jsc` structured-clone body, because JSON silently
 * mangles or rejects those values: `Map`/`Set` collapse to `{}`, `Uint8Array`
 * becomes an index object, `Date` becomes a string, `undefined`-valued keys
 * vanish, and `BigInt`/circular payloads throw. Parent and child are always the
 * same build, so the binary body needs no cross-version compatibility.
 */

export const WORKER_STDOUT_FRAME_PREFIX = "\u0001omp-worker\u0001";
export const WORKER_STDOUT_BINARY_FRAME_PREFIX = "\u0001omp-worker-bin\u0001";

/** Frames whose payload is arbitrary user data and must survive structured clone. */
const VALUE_BEARING_FRAME_TYPES: ReadonlySet<string> = new Set(["tool-call", "result"]);

/** A decoded frame plus which on-wire format carried it. */
export type WorkerStdoutFrame = { kind: "json" | "binary"; message: unknown };

function frameType(message: unknown): string | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const type = (message as { type?: unknown }).type;
	return typeof type === "string" ? type : undefined;
}

/** A machine frame too large to transfer; callers turn it into a failure for that id. */
export class WorkerStdoutFrameTooLargeError extends Error {
	readonly frameType: string;
	readonly frameId: string | undefined;
	readonly runId: string | undefined;
	readonly chars: number;

	constructor(info: { frameType: string; frameId?: string; runId?: string; chars: number; limit: number }) {
		super(
			`Worker stdout ${info.frameType} frame (${info.chars} chars) exceeds the ${info.limit}-char transfer limit`,
		);
		this.name = "WorkerStdoutFrameTooLargeError";
		this.frameType = info.frameType;
		this.frameId = info.frameId;
		this.runId = info.runId;
		this.chars = info.chars;
	}
}

function frameCorrelation(message: unknown): { type?: string; id?: string; runId?: string } {
	if (typeof message !== "object" || message === null) return {};
	const record = message as Record<string, unknown>;
	return {
		type: typeof record.type === "string" ? record.type : undefined,
		id: typeof record.id === "string" ? record.id : undefined,
		runId: typeof record.runId === "string" ? record.runId : undefined,
	};
}

export function encodeWorkerStdoutFrame(message: unknown, maxLineChars: number = WORKER_STDOUT_MAX_LINE_CHARS): string {
	const wrap = (prefix: string, body: string): string => {
		const line = `${prefix}${body}`;
		// Both delimiter newlines are part of the on-wire frame.
		const chars = line.length + 2;
		if (chars > maxLineChars) {
			const correlation = frameCorrelation(message);
			throw new WorkerStdoutFrameTooLargeError({
				frameType: correlation.type ?? "unknown",
				frameId: correlation.id,
				runId: correlation.runId,
				chars,
				limit: maxLineChars,
			});
		}
		return `\n${line}\n`;
	};
	const type = frameType(message);
	if (type !== undefined && VALUE_BEARING_FRAME_TYPES.has(type)) {
		const body = serialize(message, { binaryType: "nodebuffer" }).toString("base64");
		return wrap(WORKER_STDOUT_BINARY_FRAME_PREFIX, body);
	}
	return wrap(WORKER_STDOUT_FRAME_PREFIX, JSON.stringify(message));
}

export function decodeWorkerStdoutFrame(line: string): WorkerStdoutFrame | undefined {
	if (line.startsWith(WORKER_STDOUT_BINARY_FRAME_PREFIX)) {
		try {
			const body = line.slice(WORKER_STDOUT_BINARY_FRAME_PREFIX.length);
			return { kind: "binary", message: deserialize(Buffer.from(body, "base64")) };
		} catch {
			return undefined;
		}
	}
	if (!line.startsWith(WORKER_STDOUT_FRAME_PREFIX)) return undefined;
	try {
		return { kind: "json", message: JSON.parse(line.slice(WORKER_STDOUT_FRAME_PREFIX.length)) as unknown };
	} catch {
		return undefined;
	}
}

/**
 * Largest single stdout line retained by the parent. Value-bearing frames are
 * base64 structured clones; the largest legal one carries a 16 MiB inline
 * artifact (~22 MiB encoded), so this leaves headroom without letting a raw
 * write with no newline grow the buffer without bound.
 */
export const WORKER_STDOUT_MAX_LINE_CHARS = 64 * 1024 * 1024;

/**
 * Incremental newline scanner for a worker stdout shared by framed messages
 * and raw/native writes. Each push emits complete lines; an unterminated line
 * past `maxLineChars` is dropped and scanning resyncs at its newline, so
 * frames written after the oversized run still reach the subscriber. Scan
 * only incoming text and join split lines once, at their newline or EOF.
 */
export class WorkerStdoutLineScanner {
	#parts: string[] = [];
	#pendingChars = 0;
	#dropping = false;
	#onLine: (line: string) => void;

	constructor(
		onLine: (line: string) => void,
		private readonly maxLineChars: number = WORKER_STDOUT_MAX_LINE_CHARS,
	) {
		this.#onLine = onLine;
	}

	push(text: string): void {
		if (!text) return;
		let start = 0;
		if (this.#dropping) {
			const newline = text.indexOf("\n");
			if (newline < 0) return;
			this.#dropping = false;
			start = newline + 1;
		}
		while (start < text.length) {
			const newline = text.indexOf("\n", start);
			const end = newline < 0 ? text.length : newline;
			const length = this.#pendingChars + (end - start);
			if (length > this.maxLineChars) {
				this.#parts.length = 0;
				this.#pendingChars = 0;
				this.#dropping = newline < 0;
			} else if (newline < 0) {
				this.#parts.push(text.slice(start));
				this.#pendingChars = length;
			} else if (this.#pendingChars === 0) {
				this.#onLine(text.slice(start, end));
			} else {
				if (end > start) this.#parts.push(text.slice(start, end));
				this.#emitPending();
			}
			start = end + 1;
		}
	}

	#emitPending(): void {
		const line = this.#parts.join("");
		this.#parts.length = 0;
		this.#pendingChars = 0;
		this.#onLine(line);
	}

	/** Emit a final unterminated line at EOF unless it was already dropped. */
	flush(): void {
		if (this.#pendingChars) this.#emitPending();
		this.#dropping = false;
	}
}
