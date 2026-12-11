/**
 * Supervises child processes for bundled Superpowers scripts. Captures or
 * inherits their streams and tears them down on abort, postmortem cleanup,
 * or parent exit.
 */
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";

/** Minimal view of a Bun child the supervisor observes and signals. */
interface SupervisedProcess {
	readonly pid: number;
	readonly exitCode: number | null;
	readonly signalCode: NodeJS.Signals | null;
	readonly exited: Promise<number>;
	kill(signal?: number | NodeJS.Signals): void;
}

type SpawnedProcess = SupervisedProcess & {
	readonly stdout?: ReadableStream<Uint8Array>;
	readonly stderr?: ReadableStream<Uint8Array>;
};

export interface ProcessSupervisorOptions {
	readonly command: readonly string[];
	readonly cwd: string;
	/** Extra environment merged over the parent's; the parent environment is never replaced. */
	readonly env?: Readonly<Record<string, string>>;
	readonly stdin: "ignore" | "inherit";
	/** Pipe stdout/stderr back to the caller instead of inheriting them. */
	readonly capture: boolean;
	readonly signal?: AbortSignal;
	/**
	 * Terminate the child's descendant tree: the child owns a POSIX process
	 * group and Windows uses the native handle / `taskkill /T /F`. Without it,
	 * only the direct child is signalled.
	 */
	readonly treeKill?: boolean;
	/** Postmortem registration prefix, e.g. `superpowers-process`. */
	readonly cleanupKey: string;
	/** Extra teardown after the child exits (e.g. stopping a detached server). */
	readonly onStop?: () => Promise<void>;
}

export interface SupervisedProcessResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

async function captureText(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
	return stream ? new Response(stream).text() : "";
}

async function terminateProcess(
	child: SupervisedProcess,
	handle: Process | null,
	detached: boolean,
	treeKill: boolean,
): Promise<void> {
	// No early return for an exited root: it can leave descendants (holding its
	// pipes or process group) alive. `child.exited` is already resolved then, so
	// the waits below settle immediately instead of blocking on the root.
	if (treeKill && handle) {
		let rootExited = child.exitCode !== null || child.signalCode !== null;
		if (!rootExited) {
			try {
				rootExited = handle.status() !== ProcessStatus.Running;
			} catch {}
		}
		if (rootExited) {
			// `terminate` reports success for an exited root without signalling
			// its descendants, so sweep the pinned tree instead: the native walk
			// finds surviving descendants by original identity and spares the
			// host PID. A stale native loader can throw synchronously, which
			// falls through to the portable kill below.
			try {
				handle.killTree();
				await child.exited.catch(() => {});
				return;
			} catch {}
		} else {
			// Native termination walks descendants on Windows and signals the
			// owned POSIX group. A stale native loader can throw synchronously
			// as well as reject, so either failure falls through to the portable
			// kill below.
			let terminated = false;
			try {
				terminated = await handle.terminate({ group: detached, timeoutMs: 1000 });
			} catch {}
			if (terminated) {
				await child.exited.catch(() => {});
				return;
			}
		}
	}
	try {
		if (treeKill && process.platform === "win32") {
			const killer = Bun.spawn(["taskkill", "/PID", String(child.pid), "/T", "/F"], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				windowsHide: true,
			});
			await killer.exited.catch(() => {});
		} else if (treeKill && detached) {
			process.kill(-child.pid, "SIGTERM");
		} else {
			child.kill("SIGTERM");
		}
	} catch {}
	const exited = child.exited.catch(() => {});
	const timeout = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => timeout.resolve(true), 1000);
	timer.unref?.();
	const timedOut = await Promise.race([exited.then(() => false), timeout.promise]);
	if (!timedOut) return;
	try {
		if (treeKill && process.platform !== "win32" && detached) process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {}
	await exited;
}

export async function runSupervisedProcess(options: ProcessSupervisorOptions): Promise<SupervisedProcessResult> {
	options.signal?.throwIfAborted();
	const treeKill = options.treeKill === true;
	const detached = treeKill && process.platform !== "win32";
	const child = Bun.spawn([...options.command], {
		cwd: options.cwd,
		detached,
		stdin: options.stdin,
		stdout: options.capture ? "pipe" : "inherit",
		stderr: options.capture ? "pipe" : "inherit",
		env: { ...process.env, ...options.env },
		windowsHide: true,
	}) as SpawnedProcess;
	// The native handle pins the child's identity for group/tree termination. It
	// is an optimization: a stale native module can throw and a just-spawned
	// process can be missing, and either must not abort the run before cleanup
	// is registered. Without it `terminateProcess` falls back to taskkill/kill.
	let processHandle: Process | null = null;
	if (treeKill) {
		try {
			processHandle = Process.fromPid(child.pid) ?? null;
		} catch {}
	}
	let stopping: Promise<void> | undefined;
	const stop = () =>
		(stopping ??= (async () => {
			try {
				await terminateProcess(child, processHandle, detached, treeKill);
			} finally {
				if (options.onStop) await options.onStop().catch(() => {});
			}
		})());
	const unregisterCleanup = postmortem.register(`${options.cleanupKey}:${child.pid}`, stop);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => {
		void stop().then(() => cancelled.reject(options.signal?.reason ?? new Error("aborted")), cancelled.reject);
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.signal?.aborted) abort();
	try {
		const [stdout, stderr, exitCode] = await Promise.race([
			Promise.all([captureText(child.stdout), captureText(child.stderr), child.exited]),
			cancelled.promise,
		]);
		if (stopping) await stopping;
		options.signal?.throwIfAborted();
		return { exitCode, stdout, stderr };
	} catch (error) {
		await stop();
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", abort);
		unregisterCleanup();
	}
}
