/**
 * Bundled Superpowers skills and their trusted script entrypoint.
 *
 * Extraction is owned by `./bundled-workflows`; this module only uses the
 * returned root, admits the exact shipped script entrypoints below, and runs
 * JavaScript with OMP's embedded Bun or a shell script with Bash. Scripts run
 * in the caller's working tree so SDD helpers act on the repository the user
 * is executing in.
 */
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, pathIsWithinLexical, TempDir } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { resolveExecutablePath } from "../subprocess/worker-client";
import { getBundledWorkflowRoot } from "./bundled-workflows";
import { runSupervisedProcess } from "./process-supervisor";

/**
 * Immutable inventory of runnable entrypoints under `vendor/superpowers`.
 * Support-only files such as `brainstorming/scripts/helper.js` (injected into
 * the served page by `server.cjs`) and the `.ts` debugging example are not
 * scripts a user can run through `omp superpowers`.
 */
const SUPERPOWERS_SCRIPT_PATHS: ReadonlySet<string> = new Set([
	"skills/brainstorming/scripts/server.cjs",
	"skills/brainstorming/scripts/start-server.sh",
	"skills/brainstorming/scripts/stop-server.sh",
	"skills/executing-plans/scripts/task-done",
	"skills/executing-plans/scripts/task-start",
	"skills/subagent-driven-development/scripts/review-package",
	"skills/subagent-driven-development/scripts/sdd-repo",
	"skills/subagent-driven-development/scripts/sdd-workspace",
	"skills/subagent-driven-development/scripts/task-brief",
	"skills/systematic-debugging/find-polluter.sh",
	"skills/writing-skills/render-graphs.js",
]);

/** Capture for SDK calls, inherit output for streaming, or also inherit terminal input. */
export type SuperpowersProcessIO = "capture" | "stream" | "terminal";

export interface SuperpowersProcessResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

const USAGE =
	"Usage: omp superpowers <relative-skill-script> [args...]\n\nExamples:\n  omp superpowers skills/writing-skills/render-graphs.js <skill-directory>\n  omp superpowers skills/subagent-driven-development/scripts/review-package [-C DIR] <plan-file> <base> <head> [output-file]\n\nRuns only trusted bundled Superpowers skill scripts. Run SDD helpers from the working tree being executed; sdd-workspace, task-brief and review-package also accept -C DIR. JavaScript uses OMP's embedded Bun; shell scripts require Bash and POSIX utilities (Git Bash on Windows). Graph rendering also requires Graphviz (dot).\n";

const JS_SCRIPT = /\.(?:c?js|mjs)$/i;

const BRAINSTORM_START_SCRIPT = "skills/brainstorming/scripts/start-server.sh";
const BRAINSTORM_STOP_SCRIPT = "skills/brainstorming/scripts/stop-server.sh";
const BRAINSTORM_HANDSHAKE_ENV = "OMP_SUPERPOWERS_HANDSHAKE";

interface BrainstormLaunch {
	readonly sessionDir: string;
	readonly serverId: string;
}

/**
 * Read the per-launch marker written by `start-server.sh`: session directory,
 * launcher pid, and the server instance id. The marker lives in a private
 * temp directory owned by this run, so it names exactly this launch.
 */
async function readBrainstormLaunch(handshake: string): Promise<BrainstormLaunch | undefined> {
	const raw = await readFile(handshake).catch(() => undefined);
	if (!raw) return undefined;
	const [sessionDir, pidText, serverId] = raw.toString("utf8").split("\0");
	if (!sessionDir || !pidText || !serverId) return undefined;
	// Git Bash session paths are POSIX even on Windows; native paths need a
	// drive or UNC root. Anything else cannot be this launcher's session dir.
	const absolute = sessionDir.startsWith("/") || path.isAbsolute(sessionDir) || /^[A-Za-z]:[\\/]/.test(sessionDir);
	if (!absolute || /[\r\n]/.test(sessionDir)) return undefined;
	const pid = Number(pidText);
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	if (!/^[A-Za-z0-9_-]{32,64}$/.test(serverId)) return undefined;
	return { sessionDir, serverId };
}

/**
 * Best-effort fallback for Windows, where the MSYS launcher can exit while the
 * native Bun server it spawned stays outside the harness's process tree. The
 * shipped `stop-server.sh` re-verifies the recorded PID against this launch's
 * server instance id before signalling, so only this session can be stopped.
 */
async function stopBrainstormServer(handshake: string, cwd: string): Promise<void> {
	try {
		const launch = await readBrainstormLaunch(handshake);
		if (!launch) return;
		// stop-server.sh runs under Git Bash, so it resolves the POSIX session
		// path and re-verifies the PID against this launch's instance id before
		// signalling anything.
		await runSuperpowersScript(BRAINSTORM_STOP_SCRIPT, [launch.sessionDir], cwd, undefined, "capture");
	} finally {
		await rm(handshake, { force: true }).catch(() => {});
	}
}

/** Normalize without granting access; the exact inventory and realpath checks decide. */
function normalizeScriptPath(relativePath: string): string[] {
	if (
		!relativePath ||
		relativePath.includes("\0") ||
		relativePath.includes("\\") ||
		path.posix.isAbsolute(relativePath) ||
		/^[a-z]:/i.test(relativePath)
	) {
		throw new Error(`Not a bundled skill script: ${relativePath}`);
	}
	const segments = relativePath.split("/");
	if (segments.some(segment => segment === "" || segment === "." || segment === ".." || segment.includes(":"))) {
		throw new Error(`Not a bundled skill script: ${relativePath}`);
	}
	if (segments[0] !== "skills" || segments.length < 2) {
		throw new Error(`Not a bundled skill script: ${relativePath}`);
	}
	return segments;
}

async function resolveBundledScript(root: string, relativePath: string): Promise<string> {
	const segments = normalizeScriptPath(relativePath);
	if (!SUPERPOWERS_SCRIPT_PATHS.has(relativePath)) throw new Error(`Not a bundled skill script: ${relativePath}`);
	const lexicalRoot = path.resolve(root);
	const lexicalTarget = path.resolve(lexicalRoot, ...segments);
	if (!pathIsWithinLexical(lexicalRoot, lexicalTarget)) throw new Error(`Not a bundled skill script: ${relativePath}`);
	const canonicalRoot = await realpath(lexicalRoot).catch(error => {
		throw new Error(`Bundled Superpowers resources are missing: ${root}`, { cause: error });
	});
	// lstat rejects symlinks and directories; only real shipped files execute.
	if (!(await lstat(lexicalTarget).catch(() => undefined))?.isFile()) {
		throw new Error(`Not a bundled skill script: ${relativePath}`);
	}
	const canonicalTarget = await realpath(lexicalTarget).catch(() => undefined);
	if (!canonicalTarget || !pathIsWithinLexical(canonicalRoot, canonicalTarget)) {
		throw new Error(`Not a bundled skill script: ${relativePath}`);
	}
	return canonicalTarget;
}

/** Bash used for shipped shell scripts; never a shell resolved by the user. */
async function findBash(): Promise<string> {
	if (process.platform !== "win32") {
		const bash = Bun.which("bash");
		if (bash) return bash;
	} else {
		// WSL's bash.exe cannot consume native paths; prefer Git for Windows Bash.
		const git = Bun.which("git");
		const candidates = [
			...(git
				? [
						path.resolve(path.dirname(git), "../bin/bash.exe"),
						path.resolve(path.dirname(git), "../../bin/bash.exe"),
					]
				: []),
			path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe"),
			path.join(process.env.LOCALAPPDATA ?? "", "Programs/Git/bin/bash.exe"),
		];
		for (const candidate of candidates) if (await Bun.file(candidate).exists()) return candidate;
	}
	throw new Error("Superpowers scripts require Bash and POSIX utilities (Git for Windows Bash on Windows)");
}

const NODE_SHIM = `#!/usr/bin/env bash
runtime="$OMP_BUN_EXECUTABLE"
if command -v cygpath >/dev/null 2>&1; then runtime="$(cygpath -u "$runtime")"; fi
exec env BUN_BE_BUN=1 "$runtime" "$@"
`;

/**
 * Publish a private `node` launcher under OMP's cache so `start-server.sh` can
 * run `node server.cjs` without Node or a preinstalled Bun. The caller's PATH
 * is only changed for this child; nothing system-wide is written.
 */
async function ensureNodeShim(): Promise<string> {
	const directory = path.join(getAgentDir(), "cache", "superpowers-bin");
	const target = path.join(directory, "node");
	const isPublished = async () => (await readFile(target, "utf8").catch(() => undefined)) === NODE_SHIM;
	if (await isPublished()) return directory;
	await mkdir(directory, { recursive: true });
	// Serialize publishing: on Windows `rename` cannot replace an existing file,
	// so concurrent first runs would otherwise race between `rm` and `rename`.
	// The same lock/temp/replace pattern publishes bundled workflow archives.
	await withFileLock(
		path.join(directory, "publish"),
		async () => {
			if (await isPublished()) return;
			const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
			try {
				await writeFile(temporary, NODE_SHIM, { mode: 0o755 });
				await chmod(temporary, 0o755).catch(() => {});
				await rm(target, { force: true }).catch(() => {});
				await rename(temporary, target);
			} finally {
				await rm(temporary, { force: true }).catch(() => {});
			}
		},
		{ retries: 600, retryDelayMs: 100 },
	);
	return directory;
}

export async function runSuperpowersScript(
	relativePath: string,
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
	io: SuperpowersProcessIO = "capture",
): Promise<SuperpowersProcessResult> {
	signal?.throwIfAborted();
	const root = await getBundledWorkflowRoot("superpowers");
	const script = await resolveBundledScript(root, relativePath);
	const executable = resolveExecutablePath();
	const shimDirectory = await ensureNodeShim().catch(error => {
		throw new Error(
			`Could not prepare the bundled node launcher under ${getAgentDir()}/cache/superpowers-bin: ${
				error instanceof Error ? error.message : String(error)
			}`,
			{ cause: error },
		);
	});
	const env: Record<string, string> = {
		OMP_BUN_EXECUTABLE: executable,
		BRAINSTORM_DIR: path.join(cwd, ".superpowers", "brainstorm"),
		PATH: `${shimDirectory}${path.delimiter}${process.env.PATH ?? ""}`,
	};
	// Windows only: the launcher records its session dir, PID and instance id in
	// a private per-launch file. Cancellation then has an exact session to hand
	// to the shipped stop-server.sh, whose own instance-id check decides whether
	// the PID is safe to signal. Other platforms, scripts and launches are
	// untouched.
	const handshake =
		process.platform === "win32" && relativePath === BRAINSTORM_START_SCRIPT
			? await TempDir.create("@omp-superpowers-").catch(() => undefined)
			: undefined;
	const handshakePath = handshake?.join("handshake");
	if (handshakePath) env[BRAINSTORM_HANDSHAKE_ENV] = handshakePath;
	const afterStop = handshakePath ? () => stopBrainstormServer(handshakePath, cwd) : undefined;
	try {
		if (JS_SCRIPT.test(relativePath)) {
			return await runSupervisedProcess({
				command: [executable, script, ...args],
				cwd,
				signal,
				env: { ...env, BUN_BE_BUN: "1" },
				stdin: io === "terminal" ? "inherit" : "ignore",
				capture: io === "capture",
				treeKill: true,
				cleanupKey: "superpowers-process",
				onStop: afterStop,
			});
		}
		const bytes = await readFile(script);
		const newline = bytes.indexOf(0x0a);
		const head = bytes.toString("utf8", 0, newline === -1 ? Math.min(bytes.length, 160) : newline);
		if (!head.startsWith("#!") || !/\b(?:bash|sh)\b/.test(head)) {
			throw new Error(`Unsupported bundled script runtime: ${relativePath}`);
		}
		const bash = await findBash();
		if (process.platform === "win32") {
			env.PATH = [
				shimDirectory,
				path.dirname(bash),
				path.resolve(path.dirname(bash), "../usr/bin"),
				process.env.PATH ?? "",
			].join(path.delimiter);
		}
		return await runSupervisedProcess({
			command: [bash, script.replaceAll("\\", "/"), ...args],
			cwd,
			signal,
			env,
			stdin: io === "terminal" ? "inherit" : "ignore",
			capture: io === "capture",
			treeKill: true,
			cleanupKey: "superpowers-process",
			onStop: afterStop,
		});
	} finally {
		await handshake?.remove().catch(() => {});
	}
}

/**
 * Run `omp superpowers`. Only the first argument is help: script flags,
 * including `--help`, belong to the script and pass through unchanged.
 */
export async function runSuperpowersCommand(argv: readonly string[], cwd: string = process.cwd()): Promise<number> {
	const script = argv[0];
	if (!script || script === "--help" || script === "-h") {
		if (script) {
			process.stdout.write(USAGE);
			return 0;
		}
		process.stderr.write(USAGE);
		return 2;
	}
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	try {
		const result = await runSuperpowersScript(script, argv.slice(1), cwd, controller.signal, "stream");
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		return result.exitCode;
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	} finally {
		process.removeListener("SIGINT", abort);
		process.removeListener("SIGTERM", abort);
	}
}
