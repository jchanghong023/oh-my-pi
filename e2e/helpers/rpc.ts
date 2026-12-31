import { AbortError, spawn } from "@oh-my-pi/pi-utils/ptree";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import type { Context } from "./suite";

type Frame = Record<string, unknown>;
type RpcContext = Pick<Context, "cwd" | "env" | "signal" | "cliArgs" | "capture" | "defer">;
type Options = { cwd?: string; env?: Record<string, string> };

interface RpcClient {
	readonly events: Frame[];
	send(command: Frame): Promise<Frame>;
	/** Send a side-channel frame (e.g. an extension UI answer) that has no response. */
	notify(frame: Frame): Promise<void>;
	close(): Promise<void>;
}

const shutdownGraceMs = 5_000;

export async function rpc(t: RpcContext, args: string[] = [], options: Options = {}): Promise<RpcClient> {
	const child = spawn(t.cliArgs(["--mode", "rpc", ...args]), {
		cwd: options.cwd ?? t.cwd,
		env: { ...t.env, ...options.env },
		stdin: "pipe",
		detached: true,
	});
	const events: Frame[] = [];
	const pending = new Map<string, PromiseWithResolvers<Frame>>();
	const reader = child.stdout.getReader();
	const captureStderr = () => {
		const stderr = child.peekStderr();
		if (stderr) t.capture(`RPC ${child.pid} stderr`, stderr);
	};
	const exit = child.exited
		.catch(() => null)
		.then(code => {
			captureStderr();
			return code;
		});
	let nextId = 0;
	let disconnected: Error | undefined;
	let streamError: Error | undefined;
	let stopping: Promise<number | null> | undefined;
	let assistantError: string | undefined;

	function disconnect(error: Error) {
		disconnected ??= error;
		for (const request of pending.values()) request.reject(disconnected);
		pending.clear();
	}

	function route(line: string) {
		const frame: unknown = JSON.parse(line);
		if (typeof frame !== "object" || frame === null || !("type" in frame) || typeof frame.type !== "string") {
			throw new Error("RPC stdout frame must be an object with a type");
		}
		if (frame.type !== "response") {
			events.push(frame);
			// Only a settled turn's final assistant error can classify a failed case.
			// A retry or a later prompt must not inherit an earlier provider failure.
			if (frame.type === "agent_start") {
				assistantError = undefined;
				t.capture("RPC 最终助手错误", "");
			} else if (frame.type === "message_end" && "message" in frame) {
				const message = frame.message;
				if (message && typeof message === "object" && "role" in message && message.role === "assistant") {
					assistantError = undefined;
					if ("stopReason" in message && message.stopReason === "error") {
						const { role, stopReason, provider, model, errorMessage } = message as Frame;
						assistantError = JSON.stringify({
							type: frame.type,
							message: { role, stopReason, provider, model, errorMessage },
						});
					}
				}
			} else if (frame.type === "session_settled" && assistantError) {
				t.capture("RPC 最终助手错误", assistantError);
			}
			return;
		}
		const id = "id" in frame ? frame.id : undefined;
		const request = typeof id === "string" ? pending.get(id) : undefined;
		if (typeof id !== "string" || !request) {
			if (!disconnected) throw new Error("RPC received a response without a matching request");
			return;
		}
		pending.delete(id);
		request.resolve(frame);
	}

	const output = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let start = 0;
				for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n", start)) {
					route(buffer.slice(start, end));
					start = end + 1;
				}
				buffer = buffer.slice(start);
			}
			if (buffer + decoder.decode()) throw new Error("RPC stdout closed in the middle of a frame");
			captureStderr();
			disconnect(new Error("RPC stdout closed before all requests completed"));
		} catch (error) {
			// JSON.parse exceptions can quote raw stdout, including secrets.
			streamError = error instanceof SyntaxError ? new Error("RPC stdout contains invalid JSON") : toError(error);
			disconnect(streamError);
		} finally {
			reader.releaseLock();
		}
	})();

	async function notify(frame: Frame) {
		t.signal.throwIfAborted();
		if (disconnected) throw disconnected;
		if (stopping) throw new Error("RPC stdin is closing");
		const line = `${JSON.stringify(frame)}\n`;
		try {
			if (!child.stdin.write(line)) throw new Error("RPC stdin is closed");
			await child.stdin.flush();
		} catch (error) {
			disconnect(new Error("Could not write RPC stdin", { cause: error }));
			throw disconnected;
		}
	}

	async function send(command: Frame): Promise<Frame> {
		t.signal.throwIfAborted();
		if (disconnected) throw disconnected;
		if (stopping) throw new Error("RPC stdin is closing");
		if (command.id !== undefined && typeof command.id !== "string")
			throw new TypeError("RPC request id must be a string");
		let id = command.id;
		if (id === undefined) {
			do {
				id = `e2e-${++nextId}`;
			} while (pending.has(id));
		}
		if (pending.has(id)) throw new Error("RPC request id is already pending");
		const request = Promise.withResolvers<Frame>();
		pending.set(id, request);
		void notify({ ...command, id }).catch(error => {
			if (pending.get(id) === request) pending.delete(id);
			request.reject(error);
		});
		return request.promise;
	}

	const abort = () => disconnect(new Error("RPC request cancelled", { cause: t.signal.reason }));
	t.signal.addEventListener("abort", abort, { once: true });

	function stop() {
		return (stopping ??= (async () => {
			const eof = Promise.resolve()
				.then(() => child.stdin.end())
				.catch(() => {});
			const drained = Promise.all([eof, exit, output]).then(([, code]) => code);
			const force = Symbol("force");
			const deadline = Promise.withResolvers<typeof force>();
			const timer = setTimeout(() => deadline.resolve(force), shutdownGraceMs);
			try {
				const result = await Promise.race([drained, deadline.promise]);
				if (result !== force) return result;
				child.kill(new AbortError("RPC did not shut down after stdin EOF", child.peekStderr()), -1);
				if (child.stdout.locked) await reader.cancel();
				await output;
				await child.wait({ allowAbort: true, allowNonZero: true });
				return null;
			} finally {
				clearTimeout(timer);
				t.signal.removeEventListener("abort", abort);
				captureStderr();
			}
		})());
	}

	t.defer(async () => {
		await stop();
	});
	return {
		events,
		send,
		notify,
		async close() {
			const code = await stop();
			if (streamError) throw streamError;
			if (code !== 0)
				throw new Error(`RPC process did not exit cleanly after stdin EOF (exit ${code ?? "by signal"})`);
		},
	};
}
