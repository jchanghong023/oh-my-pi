#!/usr/bin/env bun
// Strip macOS malloc-stack-logging vars in the parent entrypoint, before any
// subprocess/worker spawn. libmalloc reads MallocStackLogging /
// MallocStackLoggingNoCompact during malloc bootstrap (pre-main) in every child
// and warns when they're present but set to "off"; a child cannot suppress its
// own warning, so the only fix is to keep them out of the inherited env here.
// (They must be unset, not set — presence is the trigger.)
try {
	delete process.env.MallocStackLogging;
	delete process.env.MallocStackLoggingNoCompact;
} catch {}

/**
 * CLI entry point — registers all commands explicitly and delegates to the
 * lightweight CLI runner from pi-utils.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type * as WorkerThreads from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import type { CliConfig, CommandMetadata } from "@oh-my-pi/pi-utils/cli";
import type * as Logger from "@oh-my-pi/pi-utils/logger";
import type * as Postmortem from "@oh-my-pi/pi-utils/postmortem";
import {
	APP_NAME,
	getActiveProfile,
	MIN_BUN_VERSION,
	profileOwningPath,
	resolveProfileEnv,
	resolveProjectDir,
	setProfile,
	VERSION,
} from "@oh-my-pi/pi-utils/dirs";

import { materializeDatalessFiles } from "@oh-my-pi/pi-utils/dataless-files";
import { adoptJitDump } from "@oh-my-pi/pi-utils/jit-dump";
import { raiseInteractiveQos } from "@oh-my-pi/pi-utils/process-qos";
import {
	declareWorkerHostEntry,
	installWorkerInbox,
	isWorkerHostSelector,
	SHELL_PROCESS_SELECTOR,
} from "@oh-my-pi/pi-utils/worker-host";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";
import { commands, isStaticCliRequest, loadLaunchHelp, type ResolvedCliArgv, resolveCliArgv } from "./cli-commands";
import type * as LaunchArgs from "./cli/args";
import { isNativeShell, runNativeShell } from "./cli/native-shell";
import { isSessionPathArg } from "./cli/flag-tables";
import { extractProfileFlags } from "./cli/profile-bootstrap";
import { scanPrepaintArgv } from "./cli/prepaint";
import { attachRestartSupervisor, superviseRestarts } from "./cli/restart-supervisor";
import { CliUsageError as LaunchUsageError } from "./cli/usage-error";
import {
	COMPUTER_WORKER_ARG,
	PARENT_WATCHDOG_WORKER_ARG,
	MNEMOPI_STORE_WORKER_ARG,
	JUDGMENT_CACHE_WORKER_ARG,
	STATS_ACTIVITY_WORKER_ARG,
	SESSION_LEASE_WORKER_ARG,
	SUBAGENT_WORKER_ARG,
	TRANSCRIPT_INDEX_WORKER_ARG,
} from "./cli/worker-selectors";
import type * as JsProcessEntry from "./eval/js/process-entry";
import type { WorkerInbound as JsWorkerInbound, WorkerOutbound as JsWorkerOutbound } from "./eval/js/worker-protocol";
import { DAEMON_WORKER_ARG } from "./daemon/protocol";
import { MNEMOPI_EMBED_WORKER_ARG } from "./mnemopi/embed-protocol";
import { listenForPerfWindows } from "./perf/thread-listener";
import { prepareAcpTerminalAuthArgs } from "./modes/acp/terminal-auth";
import { stopPendingStartupComposer } from "./modes/startup-frame";
import { startParentWatchdog } from "./subprocess/parent-watchdog";
import type * as SessionLeaseClient from "./session/lease-client";
import { encodeWorkerStdoutFrame } from "./subprocess/stdout-frame";
import type * as WorkerClient from "./subprocess/worker-client";
import { captureHibernationWake } from "./utils/hibernation-wake";
import { captureProgramResumeToken, getProgramResumeToken } from "./utils/program-resume-token";

// Capture OSC7577_TOKEN and Tern's hibernation wake into memory and remove them
// from process.env before any subprocess, worker, or tool can inherit them.
captureProgramResumeToken();
captureHibernationWake();

if (Bun.semver.order(Bun.version, MIN_BUN_VERSION) < 0) {
	process.stderr.write(
		`error: Bun runtime must be >= ${MIN_BUN_VERSION} (found v${Bun.version}). Please upgrade: bun upgrade\n`,
	);
	process.exit(1);
}

// On Windows `process.title` is the shared console title, not a process name
// (see `setProcessName`): every omp child would retitle the pane's tab.
if (process.platform !== "win32") {
	try {
		process.title = APP_NAME;
	} catch {}
}

// `Bun.build`-API compiled Windows executables report `import.meta.main ===
// false`: the standalone loader keys the entry module with native backslashes
// (`B:\~BUN\root\cli.js`) but registers the main path with forward slashes
// (`B:/~BUN/root/cli.js`), so Bun's internal match fails. `bun build --compile`
// CLI builds are unaffected. A compiled binary's entry module is by definition
// the process entry, so the define-folded PI_COMPILED marker stands in.
const isProcessEntry = import.meta.main || process.env.PI_COMPILED === "true";
const supervised = isProcessEntry && Bun.isMainThread && attachRestartSupervisor();

/**
 * Worker inboxes must attach before this entry module reaches its first await,
 * so this branch uses Bun's synchronous CommonJS bridge. Ordinary CLI startup
 * never evaluates `node:worker_threads`.
 */
function getWorkerParentPort(): MessagePort | null {
	const workerThreads: typeof WorkerThreads = require("node:worker_threads");
	return workerThreads.parentPort;
}

/**
 * Start the speculative first frame when `--prepaint` and the launch allow it: `force` always, `off`
 * never, and the default `on` for prepaint-safe flags whose config overlays leave the cached frame
 * valid. Returns whether it started.
 */
async function beginPrepaint(argv: readonly string[]): Promise<boolean> {
	const { mode, safe, overlays } = scanPrepaintArgv(argv);
	if (mode === "off" || (mode === "on" && !safe)) return false;
	// Intentional exception to the static-import convention: this latency boundary
	// keeps the TUI graph out of worker, subcommand, help, and version launches.
	// Loading it statically would erase the measured cold-start improvement.
	const composer = await import("./modes/startup-composer");
	if (mode === "on" && !(await composer.overlaysKeepPrepaint(overlays))) return false;
	composer.beginStartupComposer({ version: VERSION });
	return true;
}

/** Complete the OS-visible process-name setup after speculative first paint. */
async function setFullProcessName(): Promise<void> {
	// Latency boundary: bun:ffi/node:os are unnecessary before the first frame.
	const { setProcessName } = await import("@oh-my-pi/pi-utils/process-name");
	setProcessName(APP_NAME);
}

function isApplicationUpdate(argv: readonly string[]): boolean {
	if (argv[0] !== "update") return false;
	// Update takes only boolean flags, so -l can also appear in a short flag group.
	for (const arg of argv) {
		if (arg === "--") break;
		if (arg === "--plugins" || /^-[^-]*l/.test(arg)) return false;
	}
	return true;
}

/**
 * Install proxy routing for all network commands; runtime TLS defaults are
 * not applied to the application updater.
 */
async function installNetworkBootstrap(runtimeTls: boolean): Promise<void> {
	// Latency boundary: proxy socket/error modules are unnecessary before the first frame.
	const { applyForkNetworkDefaults, installGlobalProxyFetch } = await import("@oh-my-pi/pi-ai/utils/proxy");
	if (runtimeTls) {
		process.env.OMP_MANAGED_GIT_SSL_FALLBACK ??= "1";
		applyForkNetworkDefaults();
	}
	installGlobalProxyFetch();
}

// Worker-host entry declaration (Worker threads and worker subprocesses
// re-enter `Bun.main` with a hidden argv selector instead of loading separate
// worker entrypoints) happens inside `runCli` after profile bootstrap:
// `@oh-my-pi/pi-utils/env` eagerly loads `.env` from the agent directory at
// import time, so it must not be imported before `setProfile` runs.

async function showHelp(config: CliConfig<CommandMetadata>): Promise<void> {
	// Root help historically loads the selected profile's environment. The
	// lazily loaded help module imports it statically after profile bootstrap.
	const [{ renderRootHelp }, { getExtraHelpText }] = await Promise.all([
		import("@oh-my-pi/pi-utils/cli"),
		import("./cli/help-extra"),
	]);
	renderRootHelp(config);
	const extra = getExtraHelpText();
	if (extra.trim().length > 0) {
		process.stdout.write(`\n${extra}\n`);
	}
}
/**
 * Smoke-test entry. Exercises bundled workers and serves the stats dashboard once.
 *
 * Purpose: catch the silent worker-load and bundled-asset regressions that hit
 * compiled binaries and the npm CLI bundle. Version/help paths do not spawn
 * worker modules or serve dashboard assets on a fresh install, so this probe is
 * the minimal end-to-end test that proves those distribution-only paths work.
 * Wired into `scripts/install-tests/run-ci.sh` so binary / source-link /
 * tarball installs all exercise it on every CI run.
 */
async function runSmokeTest(): Promise<void> {
	const { smokeTestSpotlightWorker, smokeTestSyncWorker, startServer } = await import("@oh-my-pi/omp-stats");
	const { smokeTestTinyTitleWorker } = await import("./tiny/title-client");
	const { smokeTestSttWorker } = await import("./stt/asr-client");
	const { smokeTestTtsWorker } = await import("./tts/tts-client");
	const { smokeTestMnemopiEmbedWorker } = await import("./mnemopi/embed-client");
	const { smokeTestMnemopiStoreWorker } = await import("./mnemopi/bank");
	const { smokeTestStatsActivityWorker } = await import("./stats/activity-client");
	const { smokeTestJudgmentCacheWorker } = await import("./judgment/cache-worker-client");
	const { smokeTestTranscriptIndexWorker } = await import("./session/transcript-index-client");
	const { smokeTestJsEvalWorker } = await import("./eval/js/context-manager");
	// Other smoke dependencies stay lazy so normal CLI startup does not load their worker clients.
	const { isolateDaemonForSmokeTest, probeDaemon, smokeTestDaemon } = await import("./daemon/client");
	const { smokeTestSessionLeaseWorker }: typeof SessionLeaseClient = require("./session/lease-client");
	const { smokeTestSubagentWorker } = await import("./thread/subagent-worker");
	// Every smoke that reaches the daemon must start this build's own, never the user's live one.
	const cleanupDaemon = await isolateDaemonForSmokeTest();
	try {
		await smokeTestSyncWorker();
		await smokeTestSpotlightWorker();
		await smokeTestStatsActivityWorker();
		await smokeTestJudgmentCacheWorker();
		await smokeTestTranscriptIndexWorker();

		const statsServer = await startServer(0);
		try {
			const response = await fetch(`http://127.0.0.1:${statsServer.port}/`);
			if (!response.ok) throw new Error(`stats dashboard smoke failed: HTTP ${response.status}`);
			const html = await response.text();
			if (!html.includes('<div id="root"></div>') || !html.includes("index.js")) {
				throw new Error("stats dashboard smoke failed: dashboard HTML was not served");
			}
		} finally {
			statsServer.stop();
		}

		await smokeTestTinyTitleWorker();
		await smokeTestSttWorker();
		await smokeTestJsEvalWorker();
		const { smokeTestComputerWorker } = await import("./tools/computer/supervisor");
		await smokeTestComputerWorker();
		await smokeTestTtsWorker();
		await smokeTestMnemopiEmbedWorker();
		await smokeTestMnemopiStoreWorker();
		await smokeTestDaemon();
		const leasePeer = await probeDaemon({ strict: true });
		if (!leasePeer) throw new Error("Session lease worker smoke: isolated daemon did not answer");
		try {
			await smokeTestSessionLeaseWorker(leasePeer);
		} finally {
			leasePeer.close();
		}
		await smokeTestSubagentWorker();
	} finally {
		await cleanupDaemon();
	}
	process.stdout.write("smoke-test: ok\n");
}

const TINY_WORKER_ARG = "__omp_worker_tiny_inference";
const STATS_SYNC_WORKER_ARG = "__omp_worker_stats_sync";
const STATS_SPOTLIGHT_WORKER_ARG = "__omp_worker_stats_spotlight";
const TAB_WORKER_ARG = "__omp_worker_tab";
const JS_EVAL_WORKER_ARG = "__omp_worker_js_eval";
const JS_EVAL_PROCESS_ARG = "__omp_worker_js_eval_process";
const STT_WORKER_ARG = "__omp_worker_stt";
const TTS_WORKER_ARG = "__omp_worker_tts";

async function runWorkerEntrypoint(arg: string | undefined): Promise<boolean> {
	if (arg === TINY_WORKER_ARG) {
		await runTinyWorker();
		return true;
	}
	if (arg === STATS_SYNC_WORKER_ARG || arg === STATS_SPOTLIGHT_WORKER_ARG) {
		// The stats workers handle messages via `self.onmessage`, assigned during
		// this *async* dynamic import. Bun flushes the worker's initial message
		// buffer when the entry module's top-level evaluation finishes — before
		// this dispatch completes — so anything the parent posted right after
		// spawning (the smoke ping, the first parse or build request) would be dropped.
		// Park early events and replay them once the module's handler is live.
		// Worker-thread entries using `parentPort` need the same sync-prefix
		// buffering; the computer/tab/eval cases install that inbox below.
		const scope = globalThis as unknown as { onmessage: ((event: MessageEvent) => void) | null };
		const pending: MessageEvent[] = [];
		const buffer = (event: MessageEvent): void => {
			pending.push(event);
		};
		scope.onmessage = buffer;
		if (arg === STATS_SYNC_WORKER_ARG) await import("@oh-my-pi/omp-stats/sync-worker");
		else await import("@oh-my-pi/omp-stats/spotlight-worker");
		const handler = scope.onmessage;
		if (handler && handler !== buffer) {
			for (const event of pending) handler.call(scope, event);
		}
		return true;
	}
	// Bun flushes messages the parent posted before spawn once this entry's
	// top-level evaluation completes. Install a buffering inbox synchronously
	// before binding the selected worker's real handler so the parent's
	// synchronous `init` survives. The dynamically imported tab/eval modules
	// consume the same inbox after their module evaluation begins.
	if (arg === TAB_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./tools/browser/tab-worker-entry");
		return true;
	}
	if (arg === COMPUTER_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		const { startComputerWorker } = await import("./tools/computer/worker-entry");
		startComputerWorker();
		return true;
	}
	if (arg === JS_EVAL_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./eval/js/worker-entry");
		return true;
	}
	if (arg === SUBAGENT_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./thread/subagent-worker-entry");
		return true;
	}
	if (arg === JS_EVAL_PROCESS_ARG) {
		// This selector is the synchronous bootstrap boundary: keep the evaluator
		// runtime and postmortem/inspector graph out of ordinary startup without
		// putting an await ahead of the subprocess message handler.
		const { startJsEvalProcess }: typeof JsProcessEntry = require("./eval/js/process-entry");
		// The .js subpath is the package's unconditional export for synchronous loading.
		const { interceptUnhandledRejections }: typeof Postmortem = require("@oh-my-pi/pi-utils/postmortem.js");
		// The JS evaluator forwards user-controlled payloads (tool-call args,
		// display outputs); a non-serializable one must fail that cell, not
		// SIGKILL the kernel and erase the eval session's state.
		await runJsEvalProcess(transport => startJsEvalProcess(transport, interceptUnhandledRejections));
		return true;
	}
	if (arg === STT_WORKER_ARG) {
		const { runSttWorker } = await import("./stt/asr-worker");
		await runSttWorker();
		return true;
	}
	if (arg === TTS_WORKER_ARG) {
		const { runTtsWorker } = await import("./tts/tts-worker");
		await runTtsWorker();
		return true;
	}
	if (arg === MNEMOPI_EMBED_WORKER_ARG) {
		const { startMnemopiEmbedWorker } = await import("./mnemopi/embed-worker");
		await startMnemopiEmbedWorker();
		return true;
	}
	if (arg === MNEMOPI_STORE_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./mnemopi/store-worker");
		return true;
	}
	if (arg === JUDGMENT_CACHE_WORKER_ARG) {
		// Only the selected worker host may load this module: it binds the worker's parent port.
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./judgment/cache-worker");
		return true;
	}
	if (arg === STATS_ACTIVITY_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./stats/activity-worker");
		return true;
	}
	if (arg === SESSION_LEASE_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		require("./session/lease-worker");
		return true;
	}
	if (arg === TRANSCRIPT_INDEX_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./session/transcript-index-worker");
		return true;
	}
	if (arg === PARENT_WATCHDOG_WORKER_ARG) {
		const parentPort = getWorkerParentPort();
		if (parentPort) installWorkerInbox(parentPort);
		await import("./subprocess/parent-watchdog-worker");
		return true;
	}
	if (arg === DAEMON_WORKER_ARG) {
		// Worker selectors must dispatch before the normal command graph loads.
		const { startDaemonFromEnvironment } = await import("./daemon/server");
		await startDaemonFromEnvironment();
		return true;
	}
	return false;
}

/**
 * Run the isolated JS evaluator until its parent disconnects or exits.
 * Commands arrive over IPC; replies are written synchronously to stdout so
 * cancellation cannot discard frames queued inside the runtime.
 */
async function runJsEvalProcess(
	start: (transport: {
		send(message: JsWorkerOutbound): void;
		onMessage(handler: (message: JsWorkerInbound) => void): () => void;
	}) => void,
): Promise<void> {
	const { promise: shuttingDown, resolve: shutdown } = Promise.withResolvers<void>();
	if (!process.connected) shutdown();
	const send = (message: JsWorkerOutbound): void => {
		if (!process.connected) {
			shutdown();
			return;
		}
		// Encoding and writing have different failure semantics: a payload that
		// cannot be serialized is this call's error (the worker and its state
		// survive), while a broken stdout transport means no frame can ever be
		// delivered and the worker must be shut down.
		let data: Buffer;
		try {
			data = Buffer.from(encodeWorkerStdoutFrame(message));
		} catch (error) {
			if (process.connected) throw error;
			shutdown();
			return;
		}
		try {
			let offset = 0;
			while (offset < data.length) {
				const written = fs.writeSync(1, data, offset, data.length - offset);
				if (written <= 0) throw new Error("stdout write made no progress");
				offset += written;
			}
		} catch {
			shutdown();
		}
	};
	start({
		send,
		onMessage(handler) {
			const wrap = (data: unknown): void => handler(data as JsWorkerInbound);
			process.on("message", wrap);
			return () => {
				process.off("message", wrap);
			};
		},
	});
	const initialParentPid = process.ppid;
	if (process.platform === "win32" && initialParentPid <= 0) {
		shutdown();
	} else if (initialParentPid > 0) {
		startParentWatchdog(initialParentPid);
	}
	const keepalive = setInterval(() => {}, 2 ** 30);
	// Parent went away (crashed, SIGKILL, etc.) — commit suicide so we don't
	// linger as an orphan. SIGKILL via `process.kill` keeps us symmetrical with
	// the parent's hard-kill on shutdown: skip every JS/native finalizer.
	process.on("disconnect", () => shutdown());
	try {
		await shuttingDown;
	} finally {
		clearInterval(keepalive);
	}
	process.kill(process.pid, "SIGKILL");
}

/**
 * Hidden subcommand that boots the ONNX tiny-model worker for one model over
 * stdin/stdout; the daemon's `infer` units host it, shared by every omp
 * process on the machine. It exists so `onnxruntime-node` (loaded transitively by
 * `@huggingface/transformers`) never runs in an omp address space — its NAPI
 * finalizer segfaults Bun on Windows (issue #1606).
 */
async function runTinyWorker(): Promise<void> {
	const { startTinyWorkerFromEnvironment } = await import("./tiny/worker");
	await startTinyWorkerFromEnvironment();
}

/** Resolved top-level command name (never its arguments), for the unsettled-entry report. */
let runningCommand: string | undefined;
let cliLogger: typeof Logger | undefined;
let cliPostmortem: typeof Postmortem | undefined;

/**
 * Bun's flags to hand the supervised child: all but `--cwd`. Bun already applied it to this
 * process and the child inherits the result, so a relative `--cwd` passed on would be resolved a
 * second time from inside it (`bun --cwd=packages/coding-agent` → ENOENT). Other path-valued
 * flags (`--preload`, `--env-file`) still pass through as given.
 */
function runtimeFlagsForRespawn(execArgv: readonly string[]): string[] {
	const flags: string[] = [];
	for (let i = 0; i < execArgv.length; i++) {
		const flag = execArgv[i]!;
		if (flag === "--cwd") i++;
		else if (!flag.startsWith("--cwd=")) flags.push(flag);
	}
	return flags;
}

/** Whether this CLI route can enter the terminal UI and use `/restart`. */
function canRestartFromTerminal(argv: string[]): boolean {
	const routed = resolveCliArgv(argv);
	if ("error" in routed) return false;
	const [command, ...rest] = routed.argv;
	if (command === "join" || command === "setup") return true;
	if (command !== "launch" && command !== "acp") return false;
	const { args, terminalAuth } = prepareAcpTerminalAuthArgs(rest);
	if (command === "acp" && !terminalAuth) return false;
	const { parseArgs }: typeof LaunchArgs = require("./cli/args");
	try {
		const parsed = parseArgs(args);
		return !parsed.print && parsed.mode === undefined && !parsed.help && !parsed.version;
	} catch {
		// The command owns usage diagnostics and the corresponding exit status.
		return false;
	}
}

function resolveCliProfile(explicit?: string): string | undefined {
	try {
		return resolveProfileEnv(explicit ?? process.env.OMP_PROFILE, process.env.PI_PROFILE);
	} catch {
		// An invalid profile can be pasted text, not a name. Keep it out of the diagnostic.
		throw new Error(
			'Invalid OMP profile. Use a name like "work": 1–64 lowercase letters, digits, dots, underscores, or hyphens. ' +
				"Start with a letter or digit, do not end with a dot, and avoid Windows device names like CON or NUL.",
		);
	}
}

/** Run the CLI with the given argv (no `process.argv` prefix). */
export async function runCli(argv: string[]): Promise<void> {
	// `omp zsh|bash|sh [args...]`: the whole argv belongs to the shell (`--help`,
	// `--profile`, `-c` included), so it dispatches before profile bootstrap,
	// prepaint, network setup and the command table.
	if (isNativeShell(argv[0])) {
		await runNativeShell(argv);
	}
	// A shell process (a named service, a pty command): the argv after the
	// selector is its own, its command's flags included, so it dispatches
	// before anything reads flags out of it.
	if (argv[0] === SHELL_PROCESS_SELECTOR) {
		// Command boundary: only shell processes load the engine entry here.
		const { runShellProcess } = await import("./exec/shell-process-worker");
		await runShellProcess(argv.slice(1));
	}
	let resolvedArgv = argv;
	let resolved: ResolvedCliArgv;
	let staticRequest: boolean;
	cliPostmortem?.setStartupPhase("profile selection");
	try {
		const extracted = extractProfileFlags(resolvedArgv);
		resolvedArgv = extracted.argv;
		resolved = resolveCliArgv(resolvedArgv);
		staticRequest = resolvedArgv[0] !== "--smoke-test" && "argv" in resolved && isStaticCliRequest(resolved.argv);
		// A session file under a named profile's root resumes in that profile: its models and
		// credentials live there (#22120). An ID prefix names no file and picks nothing.
		const owner =
			extracted.resume !== undefined && isSessionPathArg(extracted.resume)
				? profileOwningPath(
						extracted.cwd && !path.isAbsolute(extracted.resume)
							? path.resolve(
									// Help still uses the selected profile, but must not load the
									// Windows addon to expand the project's long path spelling.
									staticRequest ? extracted.cwd : resolveProjectDir(extracted.cwd),
									extracted.resume,
								)
							: extracted.resume,
					)
				: undefined;
		if (extracted.profile !== undefined) {
			const requested = resolveCliProfile(extracted.profile);
			if (owner !== undefined && requested !== owner) {
				throw new Error(
					`The session file belongs to profile "${owner}"; pass --profile ${owner} or drop --profile.`,
				);
			}
			setProfile(requested);
		} else if (owner !== undefined) {
			const inherited = resolveCliProfile();
			if (inherited !== undefined && inherited !== owner) {
				process.stderr.write(`Resuming in profile "${owner}", which owns the session file (not "${inherited}")\n`);
			}
			setProfile(owner);
		} else {
			// No explicit --profile: activate any OMP_PROFILE/PI_PROFILE inherited
			// from the environment. Module-load resolution deliberately swallows an
			// invalid value to avoid an uncaught throw before this try/catch is in
			// scope (see `readProfileFromEnvSafe` in dirs.ts), and callers may set
			// OMP_PROFILE after importing this module (profile aliases/tests). Surfacing
			// validation here turns `OMP_PROFILE=.. omp --version` into a clean error;
			// calling setProfile keeps every later path helper on the env-selected
			// profile instead of the default agent directory.
			setProfile(resolveCliProfile());
		}
		if (extracted.aliasName !== undefined) {
			// Command boundary: shell/path setup is used only by --alias.
			const { installProfileAlias, resolveProfileAliasCommandFromProcess } = await import("./cli/profile-alias");
			const profile = extracted.profile ?? getActiveProfile();
			if (!profile) {
				throw new Error("--alias requires --profile <name> or OMP_PROFILE");
			}
			const result = await installProfileAlias({
				profile,
				aliasName: extracted.aliasName,
				command: resolveProfileAliasCommandFromProcess(),
			});
			process.stdout.write(
				`Created ${result.aliasName} for profile ${result.profile} in ${result.configPath}\n` +
					`Restart your shell or run: ${result.reloadedWith}\n` +
					`Then use: ${result.aliasName} update, ${result.aliasName} --version, or ${result.aliasName}\n`,
			);
			return;
		}
	} catch (error) {
		// At the process entry, the fatal handler owns the startup report and exit.
		if (cliPostmortem) throw error;
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`Error: ${message}\n`);
		process.exitCode = 1;
		return;
	}

	const workerSelector = resolvedArgv[0];
	const isWorker = isWorkerHostSelector(workerSelector);
	// A worker thread re-entering the CLI still hosts nested workers, even
	// though Bun reports import.meta.main as false. SDK importers are not hosts.
	if (isProcessEntry || (!Bun.isMainThread && isWorker)) declareWorkerHostEntry();

	// Worker-thread entry dispatch must run before the first `await`: the
	// stats sync worker's buffering onmessage handler is installed in the
	// synchronous prefix of `runWorkerEntrypoint`, and Bun flushes the
	// worker's parked initial messages as soon as the entry module's
	// top-level evaluation finishes.
	if (isWorker) {
		cliPostmortem?.setStartupPhase("worker initialization");
		// Worker threads profile themselves when the main thread opens a sampling window (`dev.perfSampling`).
		if (!Bun.isMainThread) listenForPerfWindows(workerSelector);
		// Invoke dispatch first so its inbox is installed before asynchronous
		// process-name setup yields; neither dependency belongs in prepaint.
		const [dispatched] = await Promise.all([runWorkerEntrypoint(workerSelector), setFullProcessName()]);
		if (!dispatched) {
			process.stderr.write(`Error: unknown worker selector: ${workerSelector}\n`);
			process.exitCode = 1;
		} else if (cliLogger?.isStarting()) {
			cliLogger.startRuntimeLogging();
		}
		return;
	}

	if (
		process.platform === "win32" &&
		isProcessEntry &&
		Bun.isMainThread &&
		!supervised &&
		process.stdin.isTTY === true &&
		canRestartFromTerminal(resolvedArgv)
	) {
		const { resolveCliEntryCmd }: typeof WorkerClient = require("./subprocess/worker-client");
		const cmd = resolveCliEntryCmd();
		if (cmd.length > 1) cmd.splice(1, 0, ...runtimeFlagsForRespawn(process.execArgv));
		cmd.push(...argv);
		process.exitCode = await superviseRestarts(cmd, getProgramResumeToken());
		return;
	}

	// The user waits on this process (startup, typing, redraws), not on its
	// workers: on macOS its main thread runs above the default class a busy
	// machine's builds compete in.
	if (isProcessEntry) raiseInteractiveQos();
	// Before anything is spawned: worker subprocesses, shells and tools
	// inherit the policy, so reads of cloud-only files download everywhere.
	if (isProcessEntry) materializeDatalessFiles();
	// Also before anything is spawned: a startup-enabled JSC jitdump stays this process's.
	if (isProcessEntry) adoptJitDump();

	if (resolvedArgv[0] === "--license") {
		// Command boundary: bundled notices are read only when requested.
		const { formatLicenseOutput } = await import("./cli/license");
		process.stdout.write(formatLicenseOutput());
		return;
	}
	if ("error" in resolved) {
		process.stderr.write(`error: ${resolved.error}\n`);
		process.exitCode = 1;
		return;
	}
	// Before any store opens (the prepaint composer's cache included): SQLite's POSIX
	// locks would be released by any other close of the same file in this process
	// (issue #15586); OFD locks are not. Help and version open no store and load no addon.
	// A failed install is reported once the launch has a warning sink (`main.ts`,
	// `ensureSqliteLockShim`); this module stays free of pi-utils' env snapshot.
	cliPostmortem?.setStartupPhase("preparing the first frame");
	if (isProcessEntry && !staticRequest) installSqliteLockShim();
	let stopStartupComposer: (() => void) | undefined;
	if (
		!staticRequest &&
		!process.env.PI_TIMING &&
		process.stdin.isTTY === true &&
		process.stdout.isTTY === true &&
		(await beginPrepaint(resolvedArgv))
	) {
		stopStartupComposer = stopPendingStartupComposer;
	}

	try {
		// The speculative composer owns stdin before either loader yields, so input
		// typed during initialization stays buffered.
		cliPostmortem?.setStartupPhase("network and process initialization");
		await Promise.all([
			setFullProcessName(),
			// Use the routed command, not raw argv[0]: `--cwd <dir> update` is still an updater.
			staticRequest ? Promise.resolve() : installNetworkBootstrap(!isApplicationUpdate(resolved.argv)),
		]);

		if (resolvedArgv[0] === "--smoke-test") {
			await runSmokeTest();
			return;
		}

		cliPostmortem?.setStartupPhase("command loading");
		const { renderCommandHelp, run } = await import("@oh-my-pi/pi-utils/cli");
		runningCommand = resolved.argv[0];
		if (staticRequest && runningCommand === "launch") {
			// Launch shares full help metadata with root help; loading its command
			// constructor instead would import the session argument parser and addons.
			renderCommandHelp(APP_NAME, runningCommand, loadLaunchHelp());
			return;
		}
		await run({
			bin: APP_NAME,
			version: VERSION,
			argv: resolved.argv,
			commands,
			metadataHelp: showHelp,
			onCommandReady: name => {
				// Bare setup enters the same interactive startup as launch and join.
				if (
					name === "launch" ||
					name === "join" ||
					name === "acp" ||
					name === "config" ||
					(name === "setup" && resolved.argv.length === 1)
				) {
					return;
				}
				cliLogger?.startRuntimeLogging();
			},
		});
	} finally {
		stopStartupComposer?.();
	}
}

// Floating call instead of top-level await: TLA forces `--bytecode` (CJS
// lowering) builds to fail, and the entrypoint needs nothing after this.
// Failures go to postmortem so the terminal is restored before reporting. A
// settled entry leaves the exit code to the command. An entry still pending
// when the event loop drains (an await that can never
// settle) exits 1 with a diagnostic: TLA would have hung there, and a bare
// floating call exits 0 as if the command had succeeded.
// Guarded so importing `runCli` (profile CLI tests, SDK embedding) does not
// launch the agent as a side effect. Worker threads re-enter this module as
// their entry with `import.meta.main === false`, so the worker-host dispatch
// is admitted via `!Bun.isMainThread`.
if (isProcessEntry || !Bun.isMainThread) {
	const postmortem: typeof Postmortem = require("@oh-my-pi/pi-utils/postmortem.js");
	const logger: typeof Logger = require("@oh-my-pi/pi-utils/logger.js");
	cliPostmortem = postmortem;
	cliLogger = logger;
	logger.beginStartupLogging(postmortem.writeStartupDiagnostic);
	logger.setStorageWarningHandler(postmortem.writeStorageDiagnostic);
	postmortem.installProcessHandlers();
	// A one-shot CLI run (`omp --help | head`, `omp --version | true`, `omp <sub> | grep -m1`)
	// whose stdout consumer closes before the write drains gets an EPIPE that Bun surfaces as
	// an unhandled rejection. Treat a vanished stdout peer as an ordinary Unix disconnect
	// (graceful exit) rather than the fatal path. Interactive launches register their own
	// terminal lifetime; help/version/subcommand launches never start one. See #10930. The
	// registration lives for the process — a one-shot entry exits right after runCli settles.
	postmortem.registerStdioDisconnectHandling();
	const entry = runCli(process.argv.slice(2));
	postmortem.reportUnsettledEntry(entry, () => runningCommand);
	void entry.catch(error =>
		postmortem.fatal(
			error,
			runningCommand === "launch" && error instanceof LaunchUsageError
				? { exitCode: 2, hint: `Run \`${APP_NAME} --help\` for available flags.` }
				: undefined,
		),
	);
}
