import * as fs from "node:fs";
import * as path from "node:path";
import {
	$which,
	acquireFileLock,
	getAgentCacheDir,
	intranetFallbackPath,
	isEnoent,
	ptree,
	writeRuntimeManifest,
} from "@oh-my-pi/pi-utils";
import { findReadyCachePath, selectedCachePath, withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { ToolError } from "../../tools/tool-errors";
import { trackDownload } from "../../downloads/activity";
import { resolveExecutablePath } from "../../subprocess/worker-client";
import { normalizePackageRequirements } from "../package-requirements";

/** Filesystem target used for explicit JavaScript eval dependencies. */
export type JsPackageEnvironmentMode = "managed" | "project";

/** Resolved package-manager target and runtime module fallback. */
export interface JsPackageEnvironment {
	mode: JsPackageEnvironmentMode;
	/** Directory owning package.json, bun.lock, and node_modules. */
	root: string;
	/** Fallback module-resolution root consulted after the importing file's own project. */
	packageRoot?: string;
	description: string;
}

/** Inputs for one host-side Bun dependency reconciliation. */
export interface InstallJsPackagesOptions {
	cwd: string;
	packages: readonly string[];
	environment?: JsPackageEnvironmentMode;
	autoProvision: boolean;
	signal?: AbortSignal;
}

/** Selected environment plus an optional model-visible reconciliation notice. */
export interface JsPackageInstallResult {
	environment: JsPackageEnvironment;
	summary?: string;
}

const DEPENDENCY_SUMMARY_LIMIT = 32;
const LOCK_ATTEMPTS = 6_000;
const LOCK_RETRY_MS = 100;

function projectRoot(cwd: string): string {
	try {
		return fs.realpathSync(cwd);
	} catch {
		return path.resolve(cwd);
	}
}

function projectLockPath(cwd: string): string {
	const projectKey = Bun.hash(path.resolve(cwd)).toString(16).padStart(16, "0");
	const lock = path.join(getAgentCacheDir(), "eval-js", "project-locks", projectKey);
	return intranetFallbackPath(lock) ?? lock;
}

/** Resolve the shared project package root without creating files. */
export function resolveJsPackageEnvironment(
	cwd: string,
	mode: JsPackageEnvironmentMode = "managed",
): JsPackageEnvironment {
	const project = projectRoot(cwd);
	if (mode === "project") {
		return { mode, root: project, packageRoot: project, description: `project environment at ${project}` };
	}
	const key = Bun.hash(project).toString(16).padStart(16, "0");
	return managedEnvironment(selectedCachePath(path.join(getAgentCacheDir(), "eval-js", "environments", key)));
}

function managedEnvironment(root: string): JsPackageEnvironment {
	return { mode: "managed", root, packageRoot: root, description: `OMP-managed environment at ${root}` };
}

/** Inputs for {@link resolveBunAddInvocation}; production callers pass none. */
export interface BunAddInvocationOptions {
	/** Executable that re-enters the CLI (default: the running executable). */
	executable?: string;
	/** `bun` lookup on PATH (default: `$which`). */
	which?: (command: string) => string | null;
}

/**
 * Pick the command that runs `bun add` for eval package installs.
 *
 * A real `bun` on PATH runs the package manager directly. Compiled omp builds
 * may reject `BUN_BE_BUN=1` ("doesn't include the Bun command line"), so
 * re-entering the running executable is only a fallback for machines without
 * bun installed.
 */
export function resolveBunAddInvocation(options: BunAddInvocationOptions = {}): {
	command: string;
	env: Record<string, string | undefined>;
} {
	const bun = (options.which ?? (command => $which(command)))("bun");
	if (bun) return { command: bun, env: { ...Bun.env } };
	// In a compiled distribution the resolved executable is omp.
	// BUN_BE_BUN re-enters Bun's real package-manager
	// CLI instead of recursively dispatching omp's command parser.
	return { command: options.executable ?? resolveExecutablePath(), env: { ...Bun.env, BUN_BE_BUN: "1" } };
}

async function ensureManagedManifest(
	environment: JsPackageEnvironment,
	autoProvision: boolean,
	signal: AbortSignal | undefined,
): Promise<void> {
	const manifest = path.join(environment.root, "package.json");
	try {
		await fs.promises.access(manifest);
		return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	if (!autoProvision) {
		throw new ToolError(
			`The ${environment.description} has not been provisioned and eval.autoProvision is disabled. ` +
				"Enable eval.autoProvision or explicitly select %environment project. " +
				"Any existing retained JS worker was left unchanged.",
		);
	}
	signal?.throwIfAborted();
	await writeRuntimeManifest(environment.root, { dependencies: {} });
}

async function currentDependencies(root: string): Promise<string> {
	try {
		const manifest: unknown = await Bun.file(path.join(root, "package.json")).json();
		if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return "none recorded";
		const dependencies = Reflect.get(manifest, "dependencies");
		if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) return "none recorded";
		const names: string[] = [];
		for (const name in dependencies) {
			if (typeof Reflect.get(dependencies, name) === "string") names.push(name);
		}
		names.sort((left, right) => left.localeCompare(right));
		if (names.length === 0) return "none recorded";
		const visible = names.slice(0, DEPENDENCY_SUMMARY_LIMIT).join(", ");
		const omitted = names.length - DEPENDENCY_SUMMARY_LIMIT;
		return omitted > 0 ? `${visible} (+${omitted} more)` : visible;
	} catch {
		return "unavailable (package.json could not be read)";
	}
}

function installFailure(
	environment: JsPackageEnvironment,
	stdout: string,
	stderr: string,
	exitCode: number | null,
): ToolError {
	const exactOutput = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
	const detail = exactOutput || "Bun produced no diagnostic output.";
	const hint = /doesn't include the Bun command line/i.test(stderr)
		? "Install bun on PATH and retry; the compiled omp executable has no Bun package-manager CLI.\n"
		: "";
	return new ToolError(
		`Bun could not update the ${environment.description} (exit ${exitCode ?? "unknown"}). ` +
			"Any existing retained JS worker was not restarted. " +
			"Lifecycle scripts are disabled for eval installs; packages that require postinstall/native builds must be prepared explicitly outside eval.\n" +
			hint +
			detail,
	);
}

/**
 * Reconcile explicit JavaScript requirements in a host-owned package
 * environment. This never touches the persistent eval worker, so an install
 * failure or cancellation cannot discard its namespace; the executor restarts
 * a retained worker only after a successful install.
 */
export async function installJsPackages(options: InstallJsPackagesOptions): Promise<JsPackageInstallResult> {
	const mode = options.environment ?? "managed";
	let requested = resolveJsPackageEnvironment(options.cwd, mode);
	// A previous process may have installed in the persistent cache. Use that
	// environment rather than resolving imports or adding packages in an empty one.
	if (mode === "managed" && intranetFallbackPath(requested.root)) {
		const ready = await findReadyCachePath(requested.root, async root =>
			(await fs.promises.stat(path.join(root, "node_modules"))).isDirectory(),
		);
		if (ready !== undefined && ready !== requested.root) requested = managedEnvironment(ready);
	}
	const packages = normalizePackageRequirements(options.packages);
	if (packages.length === 0) return { environment: requested };

	// Only setup may retry. Never replay Bun or redirect a shared project's lock.
	const prepare = async (environment: JsPackageEnvironment) => {
		const lockPath = mode === "managed" ? `${environment.root}.install` : projectLockPath(environment.root);
		options.signal?.throwIfAborted();
		await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
		const lock = await acquireFileLock(lockPath, {
			signal: options.signal,
			retries: LOCK_ATTEMPTS,
			retryDelayMs: LOCK_RETRY_MS,
		});
		try {
			options.signal?.throwIfAborted();
			if (mode === "managed") await ensureManagedManifest(environment, options.autoProvision, options.signal);
			return { lock, environment };
		} catch (error) {
			lock.release();
			throw error;
		}
	};
	const { lock, environment } =
		mode === "managed"
			? await withCacheFallback(requested.root, root => prepare(managedEnvironment(root)))
			: await prepare(requested);
	try {
		const tracker = trackDownload("npm packages", { detail: packages.join(" ") });
		const bun = resolveBunAddInvocation();
		const result = await ptree
			.exec([bun.command, "add", "--cwd", environment.root, "--ignore-scripts", ...packages], {
				env: bun.env,
				signal: options.signal,
				allowNonZero: true,
				stderr: "full",
			})
			.catch((error: unknown) => {
				tracker.fail(error);
				throw error;
			});
		if (!result.ok) {
			// Bun's own `error: …` line names the failing package; the thrown error carries the full log.
			const bunError = result.stderr.split("\n").findLast(line => line.startsWith("error:"));
			tracker.fail(bunError?.slice("error:".length).trim() || `bun add exited ${result.exitCode ?? "abnormally"}`);
			throw installFailure(environment, result.stdout, result.stderr, result.exitCode);
		}
		tracker.done();
		options.signal?.throwIfAborted();
		const dependencies = await currentDependencies(environment.root);
		options.signal?.throwIfAborted();
		return {
			environment,
			summary: `[installed into ${environment.description}; deps: ${dependencies}; lifecycle scripts skipped]`,
		};
	} finally {
		lock.release();
	}
}
