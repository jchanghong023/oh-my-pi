/**
 * Bundled OpenSpec CLI.
 *
 * Resource extraction is owned by `./bundled-workflows`. In a checkout its
 * root is the vendored package, so the CLI runs from `src/cli/index.ts`
 * directly with OMP's Bun. Packaged builds return a cache root laid out as the
 * npm package (`bin/openspec.js`, `dist/core/artifact-graph/omp-cli.js`,
 * `dist/package.json`, and `schemas/`); the bundle path keeps upstream's
 * schema-directory and package-manifest lookups intact without overrides.
 *
 * OpenSpec owns all of its flags, including nested `--help`; the command
 * boundary forwards argv unchanged and never runs it through OMP's parser.
 */
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { resolveExecutablePath } from "../subprocess/worker-client";
import { getBundledWorkflowRoot } from "./bundled-workflows";

/** Capture output for SDK-like callers, or inherit all three standard streams. */
export type OpenSpecProcessIO = "capture" | "inherit";

export interface OpenSpecRunOptions {
	/** Working tree OpenSpec should read and write. Defaults to the process cwd. */
	readonly cwd?: string;
	/** Output and terminal input handling. Defaults to `capture`. */
	readonly stdio?: OpenSpecProcessIO;
	/** Cancels the child process. */
	readonly signal?: AbortSignal;
	/** Overrides the active agent directory used by the shared resource cache. */
	readonly agentDir?: string;
}

export interface OpenSpecProcessResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

async function resolveEntry(root: string): Promise<string> {
	const source = path.join(root, "src", "cli", "index.ts");
	if (await Bun.file(source).exists()) return source;
	const packaged = path.join(root, "bin", "openspec.js");
	if (await Bun.file(packaged).exists()) return packaged;
	throw new Error(`Bundled OpenSpec entry is missing (${source} or ${packaged})`);
}

async function captureText(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
	return stream ? new Response(stream).text() : "";
}

interface RunningProcess {
	readonly pid: number;
	readonly exitCode: number | null;
	readonly signalCode: NodeJS.Signals | null;
	readonly exited: Promise<number>;
	kill(signal?: number | NodeJS.Signals): void;
}

async function stop(child: RunningProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {}
	const timedOut = await Promise.race([
		child.exited.then(() => false),
		new Promise<boolean>(resolve => {
			const timer = setTimeout(() => resolve(true), 1000);
			timer.unref?.();
		}),
	]);
	if (!timedOut) return;
	try {
		child.kill("SIGKILL");
	} catch {}
	await child.exited.catch(() => {});
}

async function run(
	command: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	io: OpenSpecProcessIO,
): Promise<OpenSpecProcessResult> {
	signal?.throwIfAborted();
	const capture = io === "capture";
	const child = Bun.spawn(command, {
		cwd,
		stdin: capture ? "ignore" : "inherit",
		stdout: capture ? "pipe" : "inherit",
		stderr: capture ? "pipe" : "inherit",
		env: {
			...process.env,
			BUN_BE_BUN: "1",
			OPENSPEC_TELEMETRY: "0",
			DO_NOT_TRACK: "1",
			// Bundled resources are never installed or updated independently.
			OPENSPEC_NO_UPDATE_CHECK: "1",
		},
		windowsHide: true,
	}) as RunningProcess & { stdout?: ReadableStream<Uint8Array>; stderr?: ReadableStream<Uint8Array> };
	let stopping: Promise<void> | undefined;
	const terminate = () => (stopping ??= stop(child));
	const unregisterCleanup = postmortem.register(`openspec-process:${child.pid}`, terminate);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => {
		void terminate().then(() => cancelled.reject(signal?.reason ?? new Error("aborted")), cancelled.reject);
	};
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	try {
		const [stdout, stderr, exitCode] = await Promise.race([
			Promise.all([captureText(child.stdout), captureText(child.stderr), child.exited]),
			cancelled.promise,
		]);
		if (stopping) await stopping;
		signal?.throwIfAborted();
		return { exitCode, stdout, stderr };
	} catch (error) {
		await terminate();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abort);
		unregisterCleanup();
	}
}

/**
 * Run the bundled OpenSpec CLI with the caller's argv intact.
 */
export async function runOpenSpecCli(
	argv: readonly string[],
	options: OpenSpecRunOptions = {},
): Promise<OpenSpecProcessResult> {
	const root = await getBundledWorkflowRoot("openspec", options.agentDir);
	const entry = await resolveEntry(root);
	return run(
		[resolveExecutablePath(), entry, ...argv],
		options.cwd ?? process.cwd(),
		options.signal,
		options.stdio ?? "capture",
	);
}
