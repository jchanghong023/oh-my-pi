/**
 * `omp openwiki visualize` argument parsing. Mirrors the pinned upstream
 * visualizer parser: one optional wiki path, fixed port/export options, and
 * rejection of every other OpenWiki subcommand.
 */

export interface VisualizeArgs {
	/** Wiki directory, resolved against the current working directory by the runner. */
	wikiDir: string;
	/** Preferred loopback port; the server increments when it is busy. */
	port: number;
	/** Whether to open the default browser once listening. */
	open: boolean;
	/** Static export directory, or null for live viewing. */
	exportDir: string | null;
}

export type ParseVisualizeResult = { ok: true; args: VisualizeArgs } | { ok: false; error: string };

export const VISUALIZE_USAGE =
	"Usage: omp openwiki visualize [path] [--port <port>] [--port=<port>] [--no-open] [--export <dir>] [--export=<dir>]";

/** Parse only the arguments after `visualize`. */
export function parseVisualizeArgs(argv: readonly string[]): ParseVisualizeResult {
	let wikiDir = "openwiki";
	let port = 4321;
	let open = true;
	let exportDir: string | null = null;
	let sawPort = false;
	let sawNoOpen = false;
	let sawPositional = false;

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--no-open") {
			open = false;
			sawNoOpen = true;
			continue;
		}
		if (arg === "--port") {
			const rawPort = argv[index + 1];
			if (!rawPort || rawPort.startsWith("-")) {
				return { ok: false, error: "--port requires a value." };
			}
			port = Number(rawPort);
			sawPort = true;
			index += 1;
			continue;
		}
		if (arg.startsWith("--port=")) {
			port = Number(arg.slice("--port=".length));
			sawPort = true;
			continue;
		}
		if (arg === "--export") {
			const outputDir = argv[index + 1];
			if (!outputDir || outputDir.startsWith("-")) {
				return { ok: false, error: "--export requires a directory." };
			}
			exportDir = outputDir;
			index += 1;
			continue;
		}
		if (arg.startsWith("--export=")) {
			const outputDir = arg.slice("--export=".length);
			if (!outputDir) {
				return { ok: false, error: "--export requires a directory." };
			}
			exportDir = outputDir;
			continue;
		}
		if (!arg.startsWith("-") && !sawPositional) {
			wikiDir = arg;
			sawPositional = true;
			continue;
		}
		return { ok: false, error: `Unknown option for visualize: ${arg}` };
	}

	if (exportDir && (sawPort || sawNoOpen)) {
		return {
			ok: false,
			error: "--export cannot be combined with --port or --no-open.",
		};
	}
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		return { ok: false, error: "--port must be between 1024 and 65535." };
	}
	return { ok: true, args: { wikiDir, port, open, exportDir } };
}

export type OpenWikiInvocation =
	| { kind: "visualize"; args: VisualizeArgs }
	| { kind: "help"; usage: string }
	| { kind: "error"; error: string };

/** Parse the argv following `omp openwiki`. Only `visualize` exists. */
export function parseOpenWikiArgs(argv: readonly string[]): OpenWikiInvocation {
	if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
		return { kind: "help", usage: VISUALIZE_USAGE };
	}
	if (argv[0] !== "visualize") {
		return {
			kind: "error",
			error: `Unknown OpenWiki command: ${argv[0]}\n${VISUALIZE_USAGE}`,
		};
	}
	if (argv.slice(1).some(arg => arg === "--help" || arg === "-h")) {
		return { kind: "help", usage: VISUALIZE_USAGE };
	}
	const parsed = parseVisualizeArgs(argv.slice(1));
	return parsed.ok ? { kind: "visualize", args: parsed.args } : { kind: "error", error: parsed.error };
}
