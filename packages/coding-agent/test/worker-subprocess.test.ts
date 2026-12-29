import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createWorkerSubprocess, type SpawnedSubprocess } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import {
	encodeWorkerStdoutFrame,
	WORKER_STDOUT_BINARY_FRAME_PREFIX,
	WORKER_STDOUT_FRAME_PREFIX,
	WorkerStdoutFrameTooLargeError,
	WorkerStdoutLineScanner,
} from "@oh-my-pi/pi-coding-agent/subprocess/stdout-frame";

interface FakeWorkerOutbound {
	type: "pong";
	id: string;
}

interface FakeWorker {
	/** Write `bytes` to the stderr target the wrapper handed the child, as the child would. */
	writeStderr(bytes: string): void;
	/** The child exits; Bun reports it through the spawn's `onExit`. */
	exit(exitCode: number | null, signalCode: NodeJS.Signals | null): void;
}

/**
 * Stand in for the worker child at the `Bun.spawn` boundary. The contract under test is the
 * wrapper's: what it does with the stderr target and the exit Bun reports. A real child adds
 * only process start-up time, which under a loaded machine is unbounded. `stdout` supplies the
 * piped stream a `stdoutFrames` worker reads.
 */
function fakeWorkerSpawn(stdout?: ReadableStream<Uint8Array>): FakeWorker {
	let options: Bun.SpawnOptions.OptionsObject<"ignore", "ignore", number> | undefined;
	const exited = Promise.withResolvers<number>();
	const proc = {
		pid: 12345,
		stdout,
		exited: exited.promise,
		kill(signal?: NodeJS.Signals) {
			worker.exit(null, signal ?? "SIGTERM");
		},
		unref() {},
		ref() {},
	};
	const worker: FakeWorker = {
		writeStderr(bytes) {
			const fd = options?.stderr;
			if (typeof fd !== "number") throw new Error("the wrapper gave the child no stderr file");
			fs.writeSync(fd, bytes);
		},
		exit(exitCode, signalCode) {
			options?.onExit?.(proc as never, exitCode, signalCode as never);
			exited.resolve(exitCode ?? 137);
		},
	};
	spyOn(Bun, "spawn").mockImplementation(((spawnOptions: typeof options) => {
		options = spawnOptions;
		return proc;
	}) as unknown as typeof Bun.spawn);
	return worker;
}

/** Wait for the first reported worker error without racing its delivery. */
function firstWorkerError(sub: SpawnedSubprocess<FakeWorkerOutbound>): Promise<Error> {
	const { promise, resolve } = Promise.withResolvers<Error>();
	sub.errors.add(resolve);
	return promise;
}

const spawnCommand = { cmd: ["tts-worker"] };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("worker subprocess stderr survives to the exit error", () => {
	it.each([0, 64 * 1024])("surfaces the bounded stderr tail after %s bytes of noise", async bytes => {
		const stderr = "onnxruntime[Native]: cudaMemcpy failed";
		const worker = fakeWorkerSpawn();
		const sub = createWorkerSubprocess<FakeWorkerOutbound>({ spawnCommand, env: {}, exitLabel: "tts subprocess" });
		const error = firstWorkerError(sub);
		worker.writeStderr(`${"A".repeat(bytes)}${stderr}\n`);
		worker.exit(7, null);
		const { message } = await error;
		expect(message).toStartWith("tts subprocess exited with code 7");
		expect(message).toContain(stderr);
		expect(message.length).toBeLessThan(20_000);
	});

	it("does not surface intentional terminate() SIGKILLs as worker errors", async () => {
		// Piping stderr must not change the semantics of an intentional teardown. The wrapper's `terminate()` flips
		// `intentionalExit` then SIGKILLs — the error channel must stay quiet.
		fakeWorkerSpawn();
		const sub = createWorkerSubprocess<FakeWorkerOutbound>({ spawnCommand, env: {}, exitLabel: "tts subprocess" });
		let errored = false;
		sub.errors.add(() => {
			errored = true;
		});
		sub.intentionalExit.value = true;
		sub.proc.kill("SIGKILL");
		// Wait for both process reap AND stderr drain so any latent error
		// path has had its shot at firing before we assert silence.
		await sub.proc.exited;
		await sub.stderrDrained;
		expect(errored).toBe(false);
	});
});

/**
 * Bun raises a malformed or truncated advanced-IPC frame from a worker as a
 * process-level `uncaughtException` in the PARENT (oven-sh/bun#37287), not in the
 * channel's `ipc()` callback. The postmortem handler must recognize that decode
 * error (`isWorkerIpcDeserializeError`), keep the session alive, and fault every
 * active advanced-IPC worker so its owning client rejects in-flight requests.
 */
describe("malformed worker IPC frame does not terminate the parent", () => {
	it("contains an advanced-serialization decode failure to the worker instead of exiting the session", async () => {
		const repoRoot = path.resolve(import.meta.dir, "..");
		// Bun advanced-IPC frame with an invalid structured-clone body, written
		// raw to the IPC fd (3), then the child blocks forever. Staying alive is
		// the point: the malformed frame — not an exit — must fault the worker.
		// On Windows the IPC fd is a libuv ipc-mode named pipe that wraps every
		// write in a 16-byte frame header ({flags=HAS_DATA, 0, length, 0}); an
		// unwrapped raw write is rejected by libuv and silently closes the
		// channel without ever reaching Bun's deserializer.
		const childScript =
			'const body = Buffer.from([2, 4, 0, 0, 0, 0xde, 0xad, 0xbe, 0xef]); let frame = body; if (process.platform === "win32") { const header = Buffer.alloc(16); header.writeUInt32LE(1, 0); header.writeUInt32LE(body.length, 8); frame = Buffer.concat([header, body]); } require("node:fs").writeSync(3, frame); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);';
		// Runs in a spawned `bun -e` parent that installs the postmortem
		// uncaughtException handler under test, as the CLI does at startup.
		const wrapperScript = `
			import { postmortem } from "@oh-my-pi/pi-utils";
			import { createWorkerSubprocess } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
			postmortem.installProcessHandlers();
			const worker = createWorkerSubprocess({
				spawnCommand: { cmd: [process.execPath, "-e", ${JSON.stringify(childScript)}] },
				env: {},
				exitLabel: "malformed IPC child",
				unref: false,
			});
			const { promise: errored, resolve } = Promise.withResolvers();
			worker.errors.add(resolve);
			// The bad frame is contained and faults the worker's error channel even
			// though the child never exits on its own.
			const err = await errored;
			process.stdout.write("FAULTED:" + err.message);
		`;
		const proc = Bun.spawn([process.execPath, "-e", wrapperScript], {
			cwd: repoRoot,
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PI_TEST_RUNTIME: "0" },
		});
		const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		expect(exitCode).toBe(0);
		expect(stdout).toContain("FAULTED:");
		expect(stdout).toContain("worker sent a malformed IPC frame");
	}, 20_000);

	it("still faults on an unrelated TypeError with the same message but a real stack", async () => {
		// Guards the narrowed matcher: an application-thrown `TypeError` carrying
		// this exact message but a populated stack must stay on the fatal path,
		// so a genuine bug is never silently swallowed as a worker IPC frame.
		const repoRoot = path.resolve(import.meta.dir, "..");
		const wrapperScript = `
			import { postmortem } from "@oh-my-pi/pi-utils";
			import "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
			postmortem.installProcessHandlers();
			process.stdout.write("BEFORE_THROW");
			queueMicrotask(() => { throw new TypeError("Unable to deserialize data."); });
		`;
		const proc = Bun.spawn([process.execPath, "-e", wrapperScript], {
			cwd: repoRoot,
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PI_TEST_RUNTIME: "0" },
		});
		const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		expect(exitCode).toBe(1);
		expect(stdout).toBe("BEFORE_THROW");
	}, 20_000);
});

describe("worker stdout frame dispatch", () => {
	function stdoutWorker() {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stdout = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		fakeWorkerSpawn(stdout);
		const sub = createWorkerSubprocess<FakeWorkerOutbound>({
			spawnCommand,
			env: {},
			exitLabel: "stdout subprocess",
			stdoutFrames: true,
		});
		return { sub, controller };
	}

	it("delivers later frames after unterminated raw output and a throwing frame handler", async () => {
		const { sub, controller } = stdoutWorker();
		const received: string[] = [];
		const bothFrames = Promise.withResolvers<void>();
		// Subscribed first so every frame reaches it before the collecting handler.
		sub.inbound.add(() => {
			throw new Error("handler boom");
		});
		sub.inbound.add(message => {
			received.push(message.id);
			if (received.length === 2) bothFrames.resolve();
		});
		const encoder = new TextEncoder();
		controller.enqueue(encoder.encode("native output without a newline"));
		controller.enqueue(encoder.encode(encodeWorkerStdoutFrame({ type: "pong", id: "one" })));
		controller.enqueue(encoder.encode("more native output"));
		controller.enqueue(encoder.encode(encodeWorkerStdoutFrame({ type: "result", id: "two" })));
		controller.close();
		await bothFrames.promise;
		expect(received).toEqual(["one", "two"]);
	});

	it("skips broken control and binary frames and delivers the final result even without a trailing newline", async () => {
		const { sub, controller } = stdoutWorker();
		const received: unknown[] = [];
		sub.inbound.add(message => received.push(message));
		const result = { type: "result", id: "last", value: new Map([[1, new Uint8Array([0, 255])]]) };
		const broken = `${WORKER_STDOUT_FRAME_PREFIX}{\n${WORKER_STDOUT_BINARY_FRAME_PREFIX}AA==\n`;
		const large = { type: "result", id: "large", value: "0123456789abcdef".repeat(65536) };
		const next = { type: "pong", id: "next" };
		const encoder = new TextEncoder();
		const bytes = encoder.encode(encodeWorkerStdoutFrame(large));
		controller.enqueue(encoder.encode(broken));
		for (let offset = 0; offset < bytes.length - 1; offset += 1024) {
			controller.enqueue(bytes.subarray(offset, Math.min(offset + 1024, bytes.length - 1)));
		}
		const tail = `\n${encodeWorkerStdoutFrame(next)}${encodeWorkerStdoutFrame(result).trimEnd()}`;
		controller.enqueue(encoder.encode(tail.slice(0, -4)));
		controller.enqueue(encoder.encode(tail.slice(-4)));
		controller.close();
		await sub.stdoutDrained;
		expect(received).toEqual([large, next, result]);
	});

	it("delivers the last queued result before reporting EOF from a still-running worker", async () => {
		const { sub, controller } = stdoutWorker();
		const received: string[] = [];
		sub.inbound.add(message => received.push(message.id));
		const error = firstWorkerError(sub);
		const atDrain = sub.stdoutDrained.then(() => [...received]);
		controller.enqueue(new TextEncoder().encode(encodeWorkerStdoutFrame({ type: "result", id: "last" })));
		controller.close();
		expect(await atDrain).toEqual(["last"]);
		expect((await error).message).toBe("stdout subprocess: stdout frame stream closed");
	});

	it("surfaces an unrecoverable stdout read error to the error handlers", async () => {
		const { sub, controller } = stdoutWorker();
		const error = firstWorkerError(sub);
		controller.error(new Error("pipe exploded"));
		const err = await error;
		expect(err.message).toContain("stdout subprocess: stdout frame reader failed");
		expect((err.cause as Error).message).toBe("pipe exploded");
	});

	it("drops overlong lines and keeps frames after their newline", () => {
		const lines: string[] = [];
		const scanner = new WorkerStdoutLineScanner(line => lines.push(line), 64);
		const first = encodeWorkerStdoutFrame({ type: "pong", id: "after" });
		const later = encodeWorkerStdoutFrame({ type: "pong", id: "later" });
		scanner.push("a".repeat(32));
		scanner.push("b".repeat(32));
		scanner.push(`\n${"x".repeat(64)}`);
		scanner.push("x");
		scanner.push("still unterminated");
		scanner.push(`end\n${first}tail`);
		scanner.push("y".repeat(128) + `\n${later}`);
		scanner.flush();
		expect(lines).toEqual(["a".repeat(32) + "b".repeat(32), "", first.slice(1, -1), "", later.slice(1, -1)]);
	});

	it("preserves a frame whose UTF-8 bytes straddle reads", async () => {
		const { sub, controller } = stdoutWorker();
		const got = Promise.withResolvers<string>();
		sub.inbound.add(message => got.resolve(message.id));
		const bytes = new TextEncoder().encode(encodeWorkerStdoutFrame({ type: "pong", id: "€" }));
		const split = bytes.indexOf(0xe2) + 1;
		controller.enqueue(bytes.subarray(0, split));
		controller.enqueue(bytes.subarray(split));
		controller.close();
		expect(await got.promise).toBe("€");
	});

	it("rejects an oversized machine frame at the encoding boundary with its ids", () => {
		const call = { type: "tool-call", id: "tc-1", runId: "run-1", name: "read", args: {} };
		const frame = encodeWorkerStdoutFrame(call);
		expect(encodeWorkerStdoutFrame(call, frame.length)).toBe(frame);
		const limit = frame.length - 1;
		let caught: unknown;
		try {
			encodeWorkerStdoutFrame(call, limit);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(WorkerStdoutFrameTooLargeError);
		const oversized = caught as WorkerStdoutFrameTooLargeError;
		expect(oversized.frameType).toBe("tool-call");
		expect(oversized.frameId).toBe("tc-1");
		expect(oversized.runId).toBe("run-1");
		expect(oversized.chars).toBe(frame.length);
		expect(oversized.message).toContain(`${limit}-char`);
	});
});
