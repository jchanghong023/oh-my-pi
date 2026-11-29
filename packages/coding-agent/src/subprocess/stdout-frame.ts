/**
 * One JSON message per line on a worker subprocess's stdout.
 *
 * JS-eval output frames must survive a hard kill: `process.send` queues in the
 * child's runtime and is lost when the parent SIGKILLs an aborted cell, while a
 * pipe write is already in the kernel buffer. The prefix keeps unrelated child
 * stdout (user `fs.writeSync`, stray library prints) from being parsed as a
 * frame.
 */
export const WORKER_STDOUT_FRAME_PREFIX = "\u0001omp-worker\u0001";

export function encodeWorkerStdoutFrame(message: unknown): string {
	return `${WORKER_STDOUT_FRAME_PREFIX}${JSON.stringify(message)}\n`;
}

export function decodeWorkerStdoutFrame(line: string): unknown | undefined {
	if (!line.startsWith(WORKER_STDOUT_FRAME_PREFIX)) return undefined;
	try {
		return JSON.parse(line.slice(WORKER_STDOUT_FRAME_PREFIX.length)) as unknown;
	} catch {
		return undefined;
	}
}
