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
import { resolveExecutablePath } from "../subprocess/worker-client";
import { getBundledWorkflowRoot } from "./bundled-workflows";
import { runSupervisedProcess } from "./process-supervisor";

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

/**
 * Run the bundled OpenSpec CLI with the caller's argv intact.
 */
export async function runOpenSpecCli(
	argv: readonly string[],
	options: OpenSpecRunOptions = {},
): Promise<OpenSpecProcessResult> {
	const root = await getBundledWorkflowRoot("openspec", options.agentDir);
	const entry = await resolveEntry(root);
	const capture = (options.stdio ?? "capture") === "capture";
	return runSupervisedProcess({
		command: [resolveExecutablePath(), entry, ...argv],
		cwd: options.cwd ?? process.cwd(),
		env: {
			BUN_BE_BUN: "1",
			OPENSPEC_TELEMETRY: "0",
			DO_NOT_TRACK: "1",
			// Bundled resources are never installed or updated independently.
			OPENSPEC_NO_UPDATE_CHECK: "1",
		},
		stdin: capture ? "ignore" : "inherit",
		capture,
		signal: options.signal,
		cleanupKey: "openspec-process",
	});
}
