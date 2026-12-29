/**
 * Terminal output guard: keeps unmanaged fd-1 and fd-2 writes off the
 * terminal while a TUI owns the viewport.
 *
 * Native runtimes, libraries and inherited children can write to file
 * descriptors 1 and 2 at arbitrary times. Examples include macOS libmalloc
 * diagnostics, Bun HTTP decompression diagnostics on Linux, a library's
 * `console.log`. Those bytes bypass the renderer and paint straight into the
 * viewport, or land inside one of the TUI's own escape sequences and corrupt
 * it (a terminal protocol frame then fails to parse as a whole).
 *
 * While the TUI owns the terminal, save a copy of each descriptor and dup2 a
 * redirect target over it; restore the saved copies whenever terminal
 * ownership is released (external editor, Ctrl+Z suspend, shutdown, crash
 * restore). Unmanaged output is discarded by default; it must not enter the
 * structured runtime logs or require opening a log file on the UI thread.
 *
 * Redirecting fd 1 takes the TUI's own output path with it, so a TUI that asks
 * for it must write the terminal through {@link terminalOutputFd}, a private
 * descriptor opened before any redirect. Bun's `process.stdout` holds its own
 * duplicate of the terminal (macOS), so the guard also routes
 * `process.stdout.write` to fd 1 while it is redirected.
 *
 * Only dup2 goes through bun:ffi. Saved copies come from opening `/dev/fd/N`
 * instead of `dup(N)`, because Bun opens files close-on-exec: a plain dup would
 * leak the terminal into every child spawned without explicit fd handling
 * (Rust `Command`, gitoxide filter drivers), which could then read the user's
 * keystrokes and terminal replies. fcntl is deliberately avoided: it is
 * variadic, and the arm64-darwin ABI passes variadic arguments on the stack,
 * so a fixed-arity FFI signature would read garbage for the third argument.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as tty from "node:tty";
import { ffi } from "./bun/builtin";

const STDOUT_FILENO = 1;
const STDERR_FILENO = 2;

/** A standard output descriptor the guard can redirect. */
export type GuardedOutput = "stdout" | "stderr";

const FILENO: Readonly<Record<GuardedOutput, number>> = { stdout: STDOUT_FILENO, stderr: STDERR_FILENO };

interface LibcFdOps {
	dup2(oldFd: number, newFd: number): number;
}

let libcFdOpsCache: LibcFdOps | null | undefined;

function libcFdOps(): LibcFdOps | null {
	if (libcFdOpsCache !== undefined) return libcFdOpsCache;
	libcFdOpsCache = null;
	if (process.platform === "win32" || !ffi.isAvailable) return null;
	// Darwin: dyld resolves libSystem from the shared cache. Linux: glibc
	// first, then the generic soname for musl-style layouts.
	const candidates =
		process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
		try {
			const libc = ffi.dlopen(candidate, {
				dup2: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
			}) as { symbols: LibcFdOps };
			libcFdOpsCache = libc.symbols;
			return libcFdOpsCache;
		} catch {
			// Try the next candidate; the guard stays inert if none load.
		}
	}
	return libcFdOpsCache;
}

/** Saved copy of each redirected descriptor's terminal, by descriptor number. */
const savedFds = new Map<number, number>();

/** The private terminal descriptor; see {@link terminalOutputFd}. */
let terminalFd: number | null | undefined;

/** `process.stdout.write` while fd 1 is redirected, and the own property it replaced. */
let routedWrite: { write: NodeJS.WriteStream["write"]; previous: PropertyDescriptor | undefined } | null = null;

/**
 * True when fd 2 writes would land on the same terminal the TUI paints to:
 * both stdout and stderr are ttys backed by the same device file. A stderr
 * the user already redirected (`2>file`, `2>/dev/null`, a different tty) must
 * keep flowing untouched.
 */
function stderrSharesStdoutTerminal(): boolean {
	if (!process.stdout.isTTY || !process.stderr.isTTY) return false;
	try {
		// fd 1 as it was before any redirect: its saved copy while redirected.
		const stdoutStat = fs.fstatSync(savedFds.get(STDOUT_FILENO) ?? STDOUT_FILENO);
		const stderrStat = fs.fstatSync(STDERR_FILENO);
		return stdoutStat.dev === stderrStat.dev && stdoutStat.ino === stderrStat.ino;
	} catch {
		return false;
	}
}

/**
 * A close-on-exec descriptor of the terminal fd 1 points at, opened once per
 * process and never redirected; null on Windows or when stdout is not a
 * terminal (`omp > file`, pipes).
 *
 * A TUI writes its output through this one so that {@link guardTerminalOutput}
 * may take fd 1 away from everyone else. It comes from `/dev/fd/1`, like the
 * guard's saved copies: on macOS that shares fd 1's open file description (as
 * writing fd 1 did), on Linux it reopens the same pty, so a child that flips
 * O_NONBLOCK on its inherited stdout cannot reach it. Reopening the tty by
 * name would need `ttyname` and a path that may not be reachable (containers,
 * a pty in another mount namespace); `/dev/fd/1` always names the open
 * terminal itself.
 */
export function terminalOutputFd(): number | null {
	if (terminalFd !== undefined) return terminalFd;
	terminalFd = null;
	if (process.platform === "win32") return null;
	const source = savedFds.get(STDOUT_FILENO) ?? STDOUT_FILENO;
	if (!tty.isatty(source)) return null;
	try {
		terminalFd = fs.openSync(`/dev/fd/${source}`, fs.constants.O_WRONLY);
	} catch {
		// A descriptor that cannot be reopened leaves the caller on fd 1.
	}
	return terminalFd;
}

export interface GuardTerminalOutputOptions {
	/**
	 * Redirect fd 1 as well. Only for a caller that writes the terminal through
	 * {@link terminalOutputFd}: its own output would vanish otherwise.
	 */
	stdout?: boolean;
	/** Explicit redirect target; defaults to /dev/null. */
	redirectPath?: string;
	/** Bypass the same-terminal gates. Tests only. */
	force?: boolean;
}

/**
 * Redirect fd 2 (and fd 1 with `stdout`) away from the terminal while the TUI
 * owns the viewport. Returns true when any descriptor is (already)
 * redirected. A descriptor is left alone when it does not target the terminal
 * (fd 1 not a tty, fd 2 not the stdout terminal) or cannot be reopened, and
 * the guard stays inert when libc fd operations are unavailable.
 */
export function guardTerminalOutput(options: GuardTerminalOutputOptions = {}): boolean {
	const wanted: number[] = [];
	if (!savedFds.has(STDERR_FILENO) && (options.force || stderrSharesStdoutTerminal())) wanted.push(STDERR_FILENO);
	if (options.stdout && !savedFds.has(STDOUT_FILENO) && (options.force || tty.isatty(STDOUT_FILENO))) {
		wanted.push(STDOUT_FILENO);
	}
	if (wanted.length === 0) return savedFds.size > 0;
	const libc = libcFdOps();
	if (!libc) return savedFds.size > 0;

	// First, so a descriptor that cannot be reopened (a socket: Linux refuses
	// `/dev/fd/N` for those) stays untouched, with no redirect file made when none can be.
	const copies = new Map<number, number>();
	for (const fd of wanted) {
		try {
			copies.set(fd, fs.openSync(`/dev/fd/${fd}`, fs.constants.O_WRONLY));
		} catch {
			// Leave this descriptor where it is.
		}
	}
	if (copies.size === 0) return savedFds.size > 0;

	let redirectFd: number;
	try {
		const target = options.redirectPath;
		if (target !== undefined) {
			try {
				fs.mkdirSync(path.dirname(target), { recursive: true });
				redirectFd = fs.openSync(target, "a");
			} catch {
				redirectFd = fs.openSync("/dev/null", "w");
			}
		} else {
			redirectFd = fs.openSync("/dev/null", "w");
		}
	} catch {
		for (const copy of copies.values()) fs.closeSync(copy);
		return savedFds.size > 0;
	}

	for (const [fd, copy] of copies) {
		if (libc.dup2(redirectFd, fd) === -1) {
			fs.closeSync(copy);
			continue;
		}
		savedFds.set(fd, copy);
		if (fd === STDOUT_FILENO) routeStdoutWrites();
	}
	fs.closeSync(redirectFd);
	return savedFds.size > 0;
}

/**
 * Send `process.stdout.write` to fd 1 (now the redirect target). Bun's
 * `process.stdout` writes a duplicate of the terminal it took when created
 * (macOS), which a dup2 over fd 1 does not reach.
 */
function routeStdoutWrites(): void {
	const stdout = process.stdout;
	const previous = Object.getOwnPropertyDescriptor(stdout, "write");
	const write = (
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean => {
		const done = typeof encoding === "function" ? encoding : callback;
		let error: Error | null = null;
		try {
			if (typeof chunk === "string") {
				fs.writeSync(STDOUT_FILENO, chunk, null, typeof encoding === "string" ? encoding : "utf8");
			} else {
				fs.writeSync(STDOUT_FILENO, chunk);
			}
		} catch (err) {
			error = err instanceof Error ? err : new Error(String(err));
		}
		if (done) process.nextTick(done, error);
		return true;
	};
	stdout.write = write as NodeJS.WriteStream["write"];
	routedWrite = { write: stdout.write, previous };
}

function unrouteStdoutWrites(): void {
	if (!routedWrite) return;
	const { write, previous } = routedWrite;
	routedWrite = null;
	const stdout = process.stdout;
	// A wrapper installed on top keeps calling ours, which writes fd 1: the terminal again from here on.
	if (stdout.write !== write) return;
	if (previous) Object.defineProperty(stdout, "write", previous);
	else Reflect.deleteProperty(stdout, "write");
}

/** Write a user-facing diagnostic to stderr, even while unmanaged stderr is guarded. */
export function writeUnguardedStderr(output: string): void {
	fs.writeSync(savedFds.get(STDERR_FILENO) ?? STDERR_FILENO, output);
}

/**
 * Re-point every redirected descriptor at its saved terminal. Safe to call
 * unconditionally: no-op when the guard is not active. Called at every
 * terminal-ownership release and by the postmortem fatal handlers before
 * they print, so crash reports reach the real terminal.
 */
export function releaseTerminalOutput(): void {
	if (savedFds.size === 0) return;
	const libc = libcFdOps();
	for (const [fd, saved] of savedFds) {
		libc?.dup2(saved, fd);
		try {
			fs.closeSync(saved);
		} catch {
			// The copy is process-owned; a close failure leaves nothing to recover.
		}
	}
	savedFds.clear();
	unrouteStdoutWrites();
}

/** Whether `output` is currently redirected away from the terminal. */
export function isTerminalOutputGuarded(output: GuardedOutput): boolean {
	return savedFds.has(FILENO[output]);
}
