import { deserialize, serialize } from "bun:jsc";

/**
 * One message per line on a worker subprocess's stdout.
 *
 * JS-eval output frames must survive a hard kill: `process.send` queues in the
 * child's runtime and is lost when the parent SIGKILLs an aborted cell, while a
 * pipe write is already in the kernel buffer. The prefix keeps unrelated child
 * stdout (user `fs.writeSync`, stray library prints) from being parsed as a
 * frame.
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

export function encodeWorkerStdoutFrame(message: unknown): string {
	const type = frameType(message);
	if (type !== undefined && VALUE_BEARING_FRAME_TYPES.has(type)) {
		const body = serialize(message, { binaryType: "nodebuffer" }).toString("base64");
		return `${WORKER_STDOUT_BINARY_FRAME_PREFIX}${body}\n`;
	}
	return `${WORKER_STDOUT_FRAME_PREFIX}${JSON.stringify(message)}\n`;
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
