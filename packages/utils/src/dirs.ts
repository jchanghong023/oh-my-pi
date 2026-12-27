/**
 * Centralized path helpers for omp config directories.
 *
 * Uses PI_CONFIG_DIR (default ".omp") for the config root and
 * PI_CODING_AGENT_DIR to override the agent directory. OMP_CONFIG_ROOT
 * (absolute or `~`-expanded) relocates the whole persistent root — config,
 * credentials, and sessions included — off the home directory; relative and
 * Windows drive-implicit values are ignored.
 *
 * On Linux, if XDG_DATA_HOME / XDG_STATE_HOME / XDG_CACHE_HOME environment
 * variables are set, paths are redirected to XDG-compliant locations under
 * $XDG_*_HOME/omp/. This requires running `omp config migrate` first to
 * move data to the new locations. No filesystem existence checks are performed
 * — if the env var is set, omp trusts that the migration has been done.
 *
 * Company intranet mode (OMP_OFFLINE) keeps config, credentials, and sessions
 * on the persistent root while routing caches, run logs, and stats to the
 * per-user Linux shared-memory root (/dev/shm/omp-<uid>).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isMainThread } from "node:worker_threads";
import {
	LINUX_SHARED_MEMORY_ROOT,
	offlineFromEnv as isCompanyOffline,
	resolveCacheRoot,
	resolveConfigRootOverride,
	resolveLinuxPrivateCacheRoot,
	resolveRuntimeCachePath,
} from "@oh-my-pi/pi-natives/offline-root";
import { expandWindowsLongPath } from "@oh-my-pi/pi-natives/path";
import packageJson from "../package.json" with { type: "json" };
import { isEexist, isEnoent, isEnotdir } from "./fs-error";
import type { LogLevel } from "./logger";
import { isBunTestRuntime } from "./test-runtime";

export { isCompanyOffline, resolveLinuxPrivateCacheRoot };

/** App name (e.g. "omp") */
export const APP_NAME: string = "omp";

/** Public homepage that inference gateways (OpenRouter, Vercel AI Gateway) credit omp traffic to. */
export const APP_URL: string = "https://omp.sh/";

/** Config directory name (e.g. ".omp") */
export const CONFIG_DIR_NAME: string = ".omp";

/** Ordered main settings filenames: canonical write target first, legacy-compatible YAML fallback second. */
export const MAIN_CONFIG_FILENAMES = ["config.yml", "config.yaml"] as const;

/** Version (e.g. "1.0.0") */
export const VERSION: string = packageJson.version;

/** Default User-Agent header string (e.g. "omp/17.2.12") */
export const USER_AGENT = `omp/${VERSION}`;

/**
 * omp's identity with its platform in release-asset naming, `omp/<version> (<os>-<arch>)`
 * (e.g. "omp/17.2.12 (darwin-arm64)", "omp/17.2.12 (windows-x64)").
 */
export const CLIENT_IDENTITY = `${USER_AGENT} (${process.platform === "win32" ? "windows" : process.platform}-${process.arch})`;

/** Minimum Bun version */
export const MIN_BUN_VERSION: string = packageJson.engines.bun.replace(/[^0-9.]/g, "");

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROFILE_ENV_KEYS = ["OMP_PROFILE", "PI_PROFILE"] as const;

/**
 * Names Windows treats as reserved device aliases. Matches the basename
 * itself as well as any `BASENAME.<anything>` form, because Windows reserves
 * `CON.foo`/`PRN.txt`/etc. too — using them as a profile name would let
 * `setProfile` accept the input only for directory creation to fail later
 * with a confusing `ENOENT`/`EINVAL`. Case-insensitive: NTFS treats `CON`
 * and `con` identically.
 */
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/**
 * Whether `name` is a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`,
 * `COM0`-`COM9`, `LPT0`-`LPT9`). Windows reserves these in any letter case, also
 * with an extension (`con.txt`), so no file or folder can take such a name.
 */
export function isWindowsReservedBasename(name: string): boolean {
	return WINDOWS_RESERVED_BASENAME_RE.test(name);
}

/**
 * Normalize and validate a profile name. Returns `undefined` for the implicit
 * default (empty string, whitespace, or the explicit "default" sentinel) and
 * throws for syntactically invalid or platform-reserved names.
 *
 * Exported so consumers of `@oh-my-pi/pi-utils/dirs` (CLI bootstrap, tests,
 * downstream tools) can validate user input without re-deriving the rules.
 */
export function normalizeProfileName(profile: string | undefined): string | undefined {
	const normalized = profile?.trim();
	if (!normalized || normalized === "default") return undefined;
	if (
		normalized === "." ||
		normalized === ".." ||
		normalized.endsWith(".") ||
		!PROFILE_NAME_RE.test(normalized) ||
		isWindowsReservedBasename(normalized)
	) {
		throw new Error(
			`Invalid OMP profile "${profile}". Profile names must match ${PROFILE_NAME_RE.source}, ` +
				`cannot be "." or "..", cannot end with ".", and cannot be a Windows reserved device name ` +
				`(CON, PRN, AUX, NUL, COM0-9, LPT0-9, or any of those with an extension).`,
		);
	}
	return normalized;
}

/**
 * Resolve the active profile from the two profile env vars. `OMP_PROFILE` is the
 * canonical variable and takes precedence; `PI_PROFILE` is the legacy
 * compatibility fallback, consulted only when `OMP_PROFILE` is undefined. An
 * explicitly-empty `OMP_PROFILE` therefore selects the default profile rather
 * than silently inheriting `PI_PROFILE`. Delegates validation/normalization to
 * {@link normalizeProfileName} (which throws on a syntactically invalid value).
 */
export function resolveProfileEnv(omp: string | undefined, pi: string | undefined): string | undefined {
	return normalizeProfileName(omp !== undefined ? omp : pi);
}

function getProfileFromEnv(): string | undefined {
	return resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE);
}

/**
 * Module-load profile resolution. Unlike {@link getProfileFromEnv}, an invalid
 * OMP_PROFILE/PI_PROFILE value does NOT throw here — a bad env var must not
 * crash a bare `import` of this module with an uncaught stack trace before the
 * CLI's error handling is in scope. The default profile is used instead; the
 * CLI re-validates the env (see `runCli` in coding-agent/src/cli.ts) so the
 * user still gets a clean "Invalid OMP profile" message.
 */
function readProfileFromEnvSafe(): string | undefined {
	try {
		return getProfileFromEnv();
	} catch {
		return undefined;
	}
}

/** Map only this profile's intranet runtime files, never a sibling profile or an arbitrary path. */
export function intranetFallbackPath(file: string): string | undefined {
	if (!isCompanyOffline() || !path.isAbsolute(file)) return undefined;
	const root = resolveLinuxPrivateCacheRoot();
	if (!root) return undefined;
	const override = resolveAbsoluteDir(process.env.PI_NATIVES_DIR);
	if (override?.startsWith(LINUX_SHARED_MEMORY_ROOT + path.sep) && file === path.join(override, "grammars")) {
		const persistent = path.join(dirs.configRoot, "natives", "grammars");
		return persistent === file ? undefined : persistent;
	}
	const shared = activeProfile ? path.join(root, "profiles", activeProfile) : root;
	const relative = path.relative(shared, file);
	if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return undefined;
	if (!activeProfile && (relative === "profiles" || relative.startsWith("profiles" + path.sep))) return undefined;
	const fallback = path.join(dirs.configRoot, relative);
	return fallback === path.normalize(file) ? undefined : fallback;
}

/** Retry only unavailable storage, never a lock conflict, malformed data or a failed constraint. */
export function isIntranetStorageError(error: unknown): boolean {
	// Native locks surface an OS errno in the message rather than a Node filesystem code.
	if (
		error instanceof Error &&
		/^Failed to acquire native file lock for .*\(os error (?:1|2|5|13|19|20|21|27|28|30|40|116|122)\)$/.test(
			error.message,
		)
	)
		return true;
	if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "string") return false;
	if (error.code === "EEXIST") return "syscall" in error && error.syscall === "mkdir";
	return (
		/^(?:EACCES|EPERM|ENOENT|ENOTDIR|EISDIR|ENOSPC|EDQUOT|EFBIG|EROFS|EIO|ENODEV|ESTALE|ELOOP|SQLITE_(?:FULL|CANTOPEN|READONLY|IOERR)(?:_[A-Z0-9_]+)?)$/.test(
			error.code,
		) && error.code !== "SQLITE_IOERR_CORRUPTFS"
	);
}

/** Profile-independent config root (~/.omp), shared by every omp profile. */
export function getBaseConfigRoot(): string {
	return resolveConfigRootOverride() ?? path.join(os.homedir(), getConfigDirName());
}

function getProfileConfigRoot(profile: string | undefined): string {
	const root = getBaseConfigRoot();
	return profile ? path.join(root, "profiles", profile) : root;
}

function readPiProfileFromEnvSafe(): string | undefined {
	try {
		return normalizeProfileName(process.env.PI_PROFILE);
	} catch {
		return undefined;
	}
}

function getProfileAgentDir(profile: string): string {
	return path.join(getProfileConfigRoot(profile), "agent");
}

function isProfileDerivedAgentDir(profile: string | undefined, agentDirEnv: string | undefined): boolean {
	return profile !== undefined && agentDirEnv === getProfileAgentDir(profile);
}
// =============================================================================
// Project directory
// =============================================================================

/**
 * On macOS, strip /private prefix only when both paths resolve to the same location.
 * This preserves aliases like /private/tmp -> /tmp without rewriting unrelated paths.
 */
function standardizeMacOSPath(p: string): string {
	if (process.platform !== "darwin" || !p.startsWith("/private/")) return p;
	const stripped = p.slice("/private".length);
	try {
		if (fs.realpathSync(p) === fs.realpathSync(stripped)) {
			return stripped;
		}
	} catch {}
	return p;
}

/** Keep the current directory's spelling while expanding Windows 8.3 aliases. */
function standardizeProjectPath(p: string): string {
	return process.platform === "win32" ? expandWindowsLongPath(p) : standardizeMacOSPath(p);
}

export interface EquivalentPathOptions {
	/**
	 * Resolve a path that does not exist yet through its deepest existing ancestor, keeping the
	 * missing suffix, so a symlinked parent canonicalizes the same before and after the path appears.
	 */
	throughMissing?: boolean;
	/**
	 * With `throughMissing`, a memo shared across calls, keyed by resolved input path. Every resolved
	 * path and missing-path ancestor lands in it, so a bulk scan resolves each shared directory once.
	 * Valid only while the paths it holds do not change: create one per scan.
	 */
	cache?: Map<string, string>;
}

/**
 * Drop the Windows extended-length prefix (`\\?\C:\x` → `C:\x`, `\\?\UNC\host\share` → `\\host\share`),
 * so prefixed and plain spellings of one path agree. Other device paths (`\\?\Volume{…}\x`) have no plain
 * spelling and stay as they are. Identity off Windows, where the prefix means nothing.
 */
export function stripWindowsExtendedLengthPrefix(inputPath: string): string {
	if (process.platform !== "win32" || !inputPath.startsWith("\\\\?\\")) return inputPath;
	const rest = inputPath.slice(4);
	if (/^[a-z]:/i.test(rest)) return rest;
	return /^unc\\/i.test(rest) ? `\\\\${rest.slice(4)}` : inputPath;
}

export function resolveEquivalentPath(inputPath: string, options?: EquivalentPathOptions): string {
	const resolvedPath = path.resolve(stripWindowsExtendedLengthPrefix(inputPath));
	if (options?.throughMissing) return resolveThroughMissing(resolvedPath, options.cache);
	try {
		return canonicalPath(resolvedPath);
	} catch {
		return resolvedPath;
	}
}

/** `realpathSync` plus Windows 8.3 expansion, which `realpathSync` leaves in place; throws on a missing path. */
function canonicalPath(resolvedPath: string): string {
	return expandWindowsLongPath(fs.realpathSync(resolvedPath));
}

/** Resolve a missing path through its deepest existing ancestor, keeping the missing suffix. */
function resolveThroughMissing(resolvedPath: string, cache: Map<string, string> | undefined): string {
	let result = cache?.get(resolvedPath);
	if (result !== undefined) return result;
	try {
		result = canonicalPath(resolvedPath);
	} catch {
		const parent = path.dirname(resolvedPath);
		// Only an existing path can be expanded, so the missing leaf joins after its ancestor's expansion.
		result =
			parent === resolvedPath
				? resolvedPath
				: path.join(resolveThroughMissing(parent, cache), path.basename(resolvedPath));
	}
	cache?.set(resolvedPath, result);
	return result;
}

function comparablePath(inputPath: string, options?: EquivalentPathOptions): string {
	const resolvedPath = resolveEquivalentPath(inputPath, options);
	return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

export function normalizePathForComparison(inputPath: string): string {
	return comparablePath(inputPath);
}

/**
 * Compare paths already normalized by {@link normalizePathForComparison}.
 *
 * Returns the relative path (an empty string when the paths are equal), or
 * `null` when the candidate is outside the root. Callers classifying one
 * candidate against several static roots can normalize each side once and
 * reuse the public helpers' containment semantics without repeating realpath
 * work.
 *
 * The comparison itself is lexical: it never resolves symlinks. Callers that
 * want a purely lexical check may pass `path.resolve()`d paths instead, as long
 * as both sides are prepared the same way.
 */
export function relativePathWithinNormalizedRoot(normalizedRoot: string, normalizedCandidate: string): string | null {
	const relative = path.relative(normalizedRoot, normalizedCandidate);
	// `..name` is a child; only a `..` segment leaves the root.
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	return relative;
}

/**
 * Lexical containment: `candidate` is `root` itself or below it. Symlinks are not resolved; the
 * comparison is `path.relative`'s, so it follows the platform (case-insensitive on Windows).
 * Callers resolve or normalize both sides first. Use {@link pathIsWithin} to compare through
 * symlinks.
 */
export function pathIsWithinLexical(root: string, candidate: string): boolean {
	return relativePathWithinNormalizedRoot(root, candidate) !== null;
}

/** `options` apply to `candidate` only. */
export function pathIsWithin(root: string, candidate: string, options?: EquivalentPathOptions): boolean {
	const normalizedRoot = normalizePathForComparison(root);
	const normalizedCandidate = comparablePath(candidate, options);
	return relativePathWithinNormalizedRoot(normalizedRoot, normalizedCandidate) !== null;
}

export function relativePathWithinRoot(root: string, candidate: string): string | null {
	const normalizedRoot = normalizePathForComparison(root);
	const normalizedCandidate = normalizePathForComparison(candidate);
	return relativePathWithinNormalizedRoot(normalizedRoot, normalizedCandidate) || null;
}

/** Get the cwd, moving to an accessible fallback if it has been removed. */
export function getAccessibleCwd(): string {
	try {
		return process.cwd();
	} catch {
		const candidates = [process.env.PWD, os.homedir(), os.tmpdir()];
		for (const candidate of candidates) {
			if (!candidate || !path.isAbsolute(candidate)) continue;
			try {
				process.chdir(candidate);
				return candidate;
			} catch {}
		}
		throw new Error("Unable to determine an accessible working directory");
	}
}

let projectDir: string | undefined;

/** Get the project directory. */
export function getProjectDir(): string {
	// Keep native path errors separate from recovery of an inaccessible cwd.
	projectDir ??= standardizeProjectPath(getAccessibleCwd());
	return projectDir;
}

/** Resolve a project directory against the current working directory. */
export function resolveProjectDir(dir: string): string {
	return standardizeProjectPath(path.resolve(dir));
}

/** Set the project directory. Only the main thread may change the process's OS cwd. */
export function setProjectDir(dir: string): void {
	const resolved = resolveProjectDir(dir);
	if (isMainThread) process.chdir(resolved);
	projectDir = resolved;
}

/** Reset the cached project directory (test seam). */
export function __resetProjectDirCacheForTests(): void {
	projectDir = undefined;
}

/** Whether a path is absent or not a directory; `strict` propagates non-missing stat failures. */
export async function directoryIsMissing(dir: string, options?: { strict?: boolean }): Promise<boolean> {
	try {
		return !(await fs.promises.stat(dir)).isDirectory();
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return true;
		if (options?.strict) throw error;
		return false;
	}
}

/** Whether a path is an existing directory; `strict` propagates non-missing stat failures. */
export async function directoryExists(dir: string, options?: { strict?: boolean }): Promise<boolean> {
	try {
		return (await fs.promises.stat(dir)).isDirectory();
	} catch (error) {
		if (options?.strict && !isEnoent(error) && !isEnotdir(error)) throw error;
		return false;
	}
}

/**
 * Whether `dir` both exists and can be entered. POSIX `stat` succeeds for a
 * directory whose own search/execute permission is denied (it only needs
 * +x on the parent chain), so existence alone does not imply `chdir` works.
 * Callers that adopt a directory as a working directory must check this
 * rather than {@link directoryExists} alone.
 */
export async function directoryIsEnterable(dir: string): Promise<boolean> {
	try {
		const [stats] = await Promise.all([fs.promises.stat(dir), fs.promises.access(dir, fs.constants.X_OK)]);
		return stats.isDirectory();
	} catch {
		return false;
	}
}

/** Whether `dir` is enterable, synchronous variant. See {@link directoryIsEnterable}. */
export function directoryIsEnterableSync(dir: string): boolean {
	try {
		fs.accessSync(dir, fs.constants.X_OK);
		return fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/**
 * `dir` (default: the project directory) when it is enterable, otherwise the
 * project directory, otherwise the home directory. Used by spawns that must
 * preserve directory-relative behavior when healthy but still start after the
 * directory was removed (e.g. a deleted worktree).
 */
export function getSafeProjectCwd(dir?: string): string {
	if (dir !== undefined && directoryIsEnterableSync(dir)) return dir;
	try {
		const projectDir = getProjectDir();
		if (directoryIsEnterableSync(projectDir)) return projectDir;
	} catch {}
	return os.homedir();
}

/** Get the config directory name relative to home (e.g. ".omp" or PI_CONFIG_DIR override). */
export function getConfigDirName(): string {
	return process.env.PI_CONFIG_DIR || CONFIG_DIR_NAME;
}

// =============================================================================
// DirResolver — cached, XDG-aware path resolution
// =============================================================================

type XdgCategory = "data" | "state" | "cache";

const WORKTREES_SUBDIR = "wt";
const REMOTE_SUBDIR = "remote";

/**
 * Resolves and caches all omp directory paths. On Linux, when XDG environment
 * variables are set, paths are redirected under $XDG_*_HOME/omp/. A new
 * instance is created whenever the agent directory changes, which naturally
 * invalidates all cached paths.
 */
class DirResolver {
	readonly configRoot: string;
	readonly agentDir: string;
	readonly #profile: string | undefined;
	#offline = isCompanyOffline();
	/** Resolve shared memory only on first intranet use. Null means no safe root. */
	#intranetCacheRoot: string | null | undefined;
	#initialCacheFallbacks: Set<string> | undefined;

	// Per-category base dirs. Without XDG, all three equal configRoot / agentDir.
	// With XDG on Linux, they point to $XDG_*_HOME/omp/.
	readonly rootDirs: Readonly<Record<XdgCategory, string>>;
	readonly #agentDirs: Record<XdgCategory, string>;
	readonly baseRootDirs: Readonly<Record<XdgCategory, string>>;
	readonly defaultAgentDir: string;
	readonly defaultAgentDataDir: string;

	// Memoized subdirectory paths, keyed by category first: one subdir string resolves to a different base per category.
	readonly #rootCache: Record<XdgCategory | "config", Map<string, string>> = {
		config: new Map(),
		data: new Map(),
		state: new Map(),
		cache: new Map(),
	};
	readonly #agentCache: Record<XdgCategory | "config", Map<string, string>> = {
		config: new Map(),
		data: new Map(),
		state: new Map(),
		cache: new Map(),
	};

	constructor(
		options: {
			agentDirOverride?: string;
			profile?: string;
			existingXdgRoots?: ReadonlySet<string>;
			defaultProfileXdgDataHome?: string;
		} = {},
	) {
		const profile = normalizeProfileName(options.profile);
		this.#profile = profile;
		this.configRoot = getProfileConfigRoot(profile);

		const defaultAgent = path.join(this.configRoot, "agent");
		const agentDirOverride = profile ? undefined : options.agentDirOverride;
		this.agentDir = agentDirOverride ? path.resolve(agentDirOverride) : defaultAgent;
		const isDefault = this.agentDir === defaultAgent;

		// XDG is a Linux convention. On supported platforms, default profile state
		// resolves under $XDG_*_HOME/omp once `omp config init-xdg` has migrated
		// the user's data. Named profiles follow a stricter rule: the XDG choice
		// is keyed on the profile-specific XDG path, never the base app root.
		//
		// Why: if we consulted the base app root for named profiles too, the same
		// profile could resolve to `~/.omp/profiles/<name>` on first activation
		// (when no $XDG_*_HOME/omp exists yet) and then silently move to
		// `$XDG_*_HOME/omp/profiles/<name>` the moment the base appeared, orphaning
		// the earlier state. Pinning on the profile path means a profile's location
		// is decided at first activation and stays put until the user explicitly
		// migrates it (e.g. by mkdir'ing the XDG profile dir).
		let xdgData: string | undefined;
		let xdgState: string | undefined;
		let xdgCache: string | undefined;
		const xdgPlatform = process.platform === "linux" || process.platform === "darwin";
		// An explicit OMP root owns profile data and caches, but not the shared session leases.
		const useXdg = xdgPlatform && !resolveConfigRootOverride();
		const exists = (dir: string) => options.existingXdgRoots?.has(dir) ?? fs.existsSync(dir);
		if (useXdg && isDefault) {
			const resolveIf = (envVar: string) => {
				const value = process.env[envVar];
				if (!value) return undefined;
				try {
					const appRoot = path.join(value, APP_NAME);
					if (profile) {
						const profilePath = path.join(appRoot, "profiles", profile);
						if (exists(profilePath)) return profilePath;
						return undefined;
					}
					return exists(appRoot) ? appRoot : undefined;
				} catch {}
				return undefined;
			};
			xdgData = resolveIf("XDG_DATA_HOME");
			xdgState = resolveIf("XDG_STATE_HOME");
			xdgCache = resolveIf("XDG_CACHE_HOME");
		}

		// XDG choice for machine-global paths (daemon scopes shared by every
		// process): keyed only on the base app root, independent of both the
		// profile and any agent-dir override, so every omp process on the machine
		// agrees on one location. These hold process-scoped runtime state
		// (sockets, tokens), so there is no migration to protect.
		const resolveBase = (envVar: string, value = process.env[envVar]) => {
			if (!useXdg) return undefined;
			if (!value) return undefined;
			try {
				const appRoot = path.join(value, APP_NAME);
				return exists(appRoot) ? appRoot : undefined;
			} catch {}
			return undefined;
		};

		this.rootDirs = {
			data: xdgData ?? this.configRoot,
			state: xdgState ?? this.configRoot,
			cache: xdgCache ?? this.configRoot,
		};
		// XDG flattens the agent/ prefix: ~/.omp/agent/sessions → $XDG_DATA_HOME/omp/sessions
		this.#agentDirs = {
			data: xdgData ?? this.agentDir,
			state: xdgState ?? this.agentDir,
			cache: xdgCache ?? this.agentDir,
		};
		const baseRoot = getBaseConfigRoot();
		const baseData = xdgData && !profile ? xdgData : resolveBase("XDG_DATA_HOME");
		if (profile) {
			const standardDefaultAgent = path.join(baseRoot, "agent");
			this.defaultAgentDir = options.agentDirOverride
				? path.resolve(options.agentDirOverride)
				: standardDefaultAgent;
			this.defaultAgentDataDir =
				this.defaultAgentDir === standardDefaultAgent
					? (resolveBase("XDG_DATA_HOME", options.defaultProfileXdgDataHome) ?? this.defaultAgentDir)
					: this.defaultAgentDir;
		} else {
			this.defaultAgentDir = this.agentDir;
			this.defaultAgentDataDir = this.#agentDirs.data;
		}
		this.baseRootDirs = {
			data: baseData ?? baseRoot,
			state: resolveBase("XDG_STATE_HOME") ?? baseRoot,
			cache: resolveBase("XDG_CACHE_HOME") ?? baseRoot,
		};
	}

	/** Only runtime caches move when OMP_OFFLINE changes; rootDirs stays persistent. */
	get cacheRoot(): string | undefined {
		const offline = isCompanyOffline();
		if (offline !== this.#offline) {
			this.#offline = offline;
			this.#rootCache.cache.clear();
			this.#agentCache.cache.clear();
			this.#initialCacheFallbacks = undefined;
		}
		if (!offline) return undefined;
		if (this.#intranetCacheRoot === undefined) this.#intranetCacheRoot = resolveCacheRoot(this.#profile) ?? null;
		// Intranet runtime files keep the same relative layout even when XDG has been migrated.
		return this.#intranetCacheRoot ?? (process.platform === "linux" ? this.configRoot : undefined);
	}

	/** A shared daemon may serve clients whose intranet setting differs from its own. */
	logDirectory(offline: boolean, access: "write" | "read-only" = "write"): string {
		if (!offline || process.platform !== "linux") return this.rootSubdir("logs", "state");
		const persistent = this.rootSubdir("logs");
		const shared =
			access === "write" && offline === isCompanyOffline()
				? this.cacheRoot
				: resolveCacheRoot(this.#profile, offline, access);
		if (!shared || shared === this.configRoot) return persistent;
		// Separate daemons for different configuration roots must not append to the same file.
		const id = Bun.CryptoHasher.hash("sha256", this.configRoot, "hex").slice(0, 32);
		return resolveRuntimeCachePath(shared, path.join("logs", id), persistent, access);
	}

	/** Check existing runtime components once on selection. Writers still handle later storage failures. */
	#runtimePath(root: string, relative: string): string {
		const persistent = path.join(this.configRoot, relative);
		const selected = root === this.configRoot ? persistent : resolveRuntimeCachePath(root, relative, persistent);
		if (selected === persistent) (this.#initialCacheFallbacks ??= new Set()).add(path.resolve(persistent));
		return selected;
	}

	isInitialIntranetFallbackPath(target: string): boolean {
		if (!this.cacheRoot || !this.#initialCacheFallbacks) return false;
		let entry = path.resolve(target);
		for (;;) {
			if (this.#initialCacheFallbacks.has(entry)) return true;
			const parent = path.dirname(entry);
			if (parent === entry) return false;
			entry = parent;
		}
	}

	/** Profile-independent config-root subdirectory, with optional XDG override. Shared across profiles. */
	baseRootSubdir(subdir: string, xdg?: XdgCategory): string {
		return path.join(xdg ? this.baseRootDirs[xdg] : getBaseConfigRoot(), subdir);
	}

	/** Config-root subdirectory, with optional XDG override. */
	rootSubdir(subdir: string, xdg?: XdgCategory): string {
		const shared = xdg === "cache" ? this.cacheRoot : undefined;
		const cache = this.#rootCache[xdg ?? "config"];
		const cached = cache.get(subdir);
		if (cached) return cached;
		const base = xdg ? this.rootDirs[xdg] : this.configRoot;
		const result = shared ? this.#runtimePath(shared, subdir) : path.join(base, subdir);
		cache.set(subdir, result);
		return result;
	}

	/** Native runtime code must stay on disk, even when model weights go to /dev/shm. */
	persistentAgentCacheSubdir(subdir: string): string {
		const base =
			process.platform === "linux" && isCompanyOffline()
				? path.join(this.configRoot, "agent")
				: this.#agentDirs.cache;
		return path.join(base, subdir);
	}

	/** Agent subdirectory, with optional XDG override. */
	agentSubdir(userAgentDir: string | undefined, subdir: string, xdg?: XdgCategory): string {
		if (!userAgentDir || userAgentDir === this.agentDir) {
			const shared = xdg === "cache" ? this.cacheRoot : undefined;
			const cache = this.#agentCache[xdg ?? "config"];
			const cached = cache.get(subdir);
			if (cached) return cached;
			const base = xdg ? this.#agentDirs[xdg] : this.agentDir;
			const result = shared ? this.#runtimePath(shared, path.join("agent", subdir)) : path.join(base, subdir);
			cache.set(subdir, result);
			return result;
		}
		return path.join(userAgentDir, subdir);
	}
}

/**
 * Decide which `PI_CODING_AGENT_DIR` value to capture as the pre-profile
 * baseline. A value equal to a profile's derived agent dir is profile-derived
 * (propagated by a parent's `setProfile`), so it must NOT be snapshotted as the
 * default-mode baseline — otherwise default mode would resolve to the profile's
 * agent dir. The profile source can be the active profile or a lower-priority
 * `PI_PROFILE` that was bypassed because `OMP_PROFILE` explicitly selected the
 * default profile. Returns `undefined` in those cases so reset falls back to the
 * standard `~/.omp/agent`.
 */
function resolvePreProfileAgentDir(
	profile: string | undefined,
	agentDirEnv: string | undefined,
	profileAgentDirSource: string | undefined = profile,
): string | undefined {
	return isProfileDerivedAgentDir(profile ?? profileAgentDirSource, agentDirEnv) ? undefined : agentDirEnv;
}

let activeProfile = readProfileFromEnvSafe();

/**
 * Resolve the default agent directory's override. A named profile reuses the
 * override captured before activation rather than its own `PI_CODING_AGENT_DIR` (see
 * {@link resolvePreProfileAgentDir}). Shared by the module-load resolver and
 * {@link refreshDirsFromEnv} so both apply identical logic.
 */
function resolveDefaultAgentDirOverride(): string | undefined {
	return activeProfile
		? preProfileAgentDirEnv
		: resolvePreProfileAgentDir(undefined, process.env.PI_CODING_AGENT_DIR, readPiProfileFromEnvSafe());
}
/**
 * Snapshot of `PI_CODING_AGENT_DIR` from before the first named-profile
 * activation. Reset paths restore this value (or its absence) instead of
 * unconditionally deleting the env var. Without the snapshot, a process started
 * with `PI_CODING_AGENT_DIR=/custom` then `setProfile("work")` then
 * `setProfile(undefined)` would silently lose `/custom` and fall back to
 * `~/.omp/agent`. Captured at module load — ignoring a profile-derived value
 * inherited from a parent's `setProfile` (see {@link resolvePreProfileAgentDir})
 * — and refreshed on `setAgentDir`, since that call is the user explicitly
 * redefining the baseline.
 */
let preProfileAgentDirEnv: string | undefined = resolvePreProfileAgentDir(
	activeProfile,
	process.env.PI_CODING_AGENT_DIR,
	activeProfile ?? readPiProfileFromEnvSafe(),
);
let dirs = new DirResolver({
	agentDirOverride: resolveDefaultAgentDirOverride(),
	profile: activeProfile,
});
/** The agent dir this process resolves without an override: under `bun test`, the developer's own. */
const DEFAULT_AGENT_DIR = path.join(getProfileConfigRoot(activeProfile), "agent");

/**
 * True in a `bun test` process still on the developer's real agent dir: no test chose another
 * ({@link setAgentDir}), or one restored it, which re-exports the real dir as `PI_CODING_AGENT_DIR`.
 * Writers of persistent agent state (history and transcript indexes, the custom-session registry)
 * skip their default stores then, so suites never leave rows or markers in the user's own state.
 */
export function isTestOnRealAgentDir(): boolean {
	return isBunTestRuntime() && dirs.agentDir === DEFAULT_AGENT_DIR;
}
// Anchor home for the resolver. Captured at module load to stay stable across
// test mocks of `os.homedir()`. `getPluginsDir(home)` compares against this so
// production callers (`home === RESOLVER_HOME`) hit the XDG-aware resolver while
// tests passing a temp HOME short-circuit to a deterministic path.
const RESOLVER_HOME = os.homedir();

/**
 * Rebuild the dirs resolver from the current environment, reusing the profile
 * resolved at module load. Directory-affecting keys (XDG_*_HOME and, in default
 * mode, `PI_CODING_AGENT_DIR`) loaded from a profile/agent `.env` only reach
 * `process.env` *after* this module froze the resolver at import time, so
 * `env.ts` calls this once after applying its `.env` files. The agent `.env`
 * location derives from the profile name + home before this runs, so the
 * rebuild re-reads only the directory vars, never the profile selection. Only
 * the dotenv bootstrap supplies the default environment's directory fallback,
 * which must not be taken from the named profile's live environment.
 */
export function refreshDirsFromEnv(
	readDefaultDotenv?: (name: string) => string | undefined,
	inheritedXdgDataHome?: string,
): void {
	if (readDefaultDotenv) {
		preProfileAgentDirEnv = activeProfile
			? preProfileAgentDirEnv || readDefaultDotenv("PI_CODING_AGENT_DIR")
			: resolveDefaultAgentDirOverride();
	}
	dirs = new DirResolver({
		agentDirOverride: resolveDefaultAgentDirOverride(),
		profile: activeProfile,
		defaultProfileXdgDataHome:
			activeProfile && readDefaultDotenv
				? inheritedXdgDataHome || readDefaultDotenv("XDG_DATA_HOME") || ""
				: undefined,
	});
}

// =============================================================================
// Root directories
// =============================================================================

/** Get the config root directory (~/.omp). */
export function getConfigRootDir(): string {
	return dirs.configRoot;
}

/** Omp-owned state locations and the checkout bases intentionally hosted within them. */
export function getManagedFileChangeRoots(): { stateRoots: string[]; workRoots: string[] } {
	const base = getBaseConfigRoot();
	const stateRoots = new Set([base, dirs.configRoot, dirs.agentDir]);
	for (const category of ["data", "state", "cache"] as const) {
		stateRoots.add(dirs.rootDirs[category]);
		stateRoots.add(dirs.baseRootDirs[category]);
	}
	const cacheRoot = dirs.cacheRoot;
	if (cacheRoot) stateRoots.add(cacheRoot);
	// A named profile can coexist with a relocated default agent in this process.
	if (preProfileAgentDirEnv) stateRoots.add(path.resolve(preProfileAgentDirEnv));

	// Legacy and XDG layouts can coexist after migration. Keep managed checkouts
	// visible in either, but don't treat a state/cache root as a checkout base.
	const workRoots = new Set([getWorktreesDir(), getRemoteDir()]);
	for (const root of new Set([base, dirs.configRoot, dirs.baseRootDirs.data, dirs.rootDirs.data])) {
		workRoots.add(path.join(root, WORKTREES_SUBDIR));
		workRoots.add(path.join(root, REMOTE_SUBDIR));
	}
	for (const root of stateRoots) workRoots.delete(root);
	return { stateRoots: [...stateRoots], workRoots: [...workRoots] };
}

/** Set the coding agent directory. Creates a fresh resolver, invalidating all cached paths. */
export function setAgentDir(dir: string): void {
	activeProfile = undefined;
	dirs = new DirResolver({ agentDirOverride: dir });
	process.env.PI_CODING_AGENT_DIR = dir;
	preProfileAgentDirEnv = dir;
	for (const key of PROFILE_ENV_KEYS) {
		delete process.env[key];
	}
}

/**
 * Test-only: reset the pre-profile `PI_CODING_AGENT_DIR` snapshot to whatever
 * the current environment looks like. Cross-suite test pollution can otherwise
 * leak a stale snapshot through `setAgentDir` and corrupt `setProfile(undefined)`
 * restore semantics. Production code MUST NOT call this — the snapshot's
 * lifecycle is owned by `setAgentDir` / `setProfile` and a runtime caller has
 * no business clearing it.
 */
export function __resetProfileSnapshotForTests(): void {
	preProfileAgentDirEnv = resolvePreProfileAgentDir(
		activeProfile,
		process.env.PI_CODING_AGENT_DIR,
		activeProfile ?? readPiProfileFromEnvSafe(),
	);
}

/**
 * Test-only: rebuild profile + directory state from the current process env.
 * Production code keeps the module-load profile stable; tests that mutate
 * `setAgentDir`/`setProfile` need an exact restore point after they put env vars
 * back.
 */
export function __resetDirsFromEnvForTests(): void {
	activeProfile = readProfileFromEnvSafe();
	__resetProfileSnapshotForTests();
	refreshDirsFromEnv();
}

/** `process.env` keys {@link setAgentDir} and {@link setProfile} write. */
const AGENT_DIR_ENV_KEYS = ["PI_CODING_AGENT_DIR", ...PROFILE_ENV_KEYS] as const;

/**
 * Test-only: capture the profile + directory state — the active profile, the
 * resolver, the pre-profile `PI_CODING_AGENT_DIR` snapshot, and the
 * `PI_CODING_AGENT_DIR`/`OMP_PROFILE`/`PI_PROFILE` env values — and return a
 * function that puts exactly that state back (an absent env value stays
 * absent). Unlike {@link __resetDirsFromEnvForTests}, the restore derives
 * nothing from the environment: the env cannot tell the active profile from an
 * `OMP_PROFILE` written after module load, and it does not hold the pre-profile
 * agent dir `setProfile(undefined)` returns to. Production code MUST NOT call
 * this.
 */
export function __saveDirsForTests(): () => void {
	const savedProfile = activeProfile;
	const savedDirs = dirs;
	const savedPreProfileAgentDirEnv = preProfileAgentDirEnv;
	const savedEnv = AGENT_DIR_ENV_KEYS.map(key => [key, process.env[key]] as const);
	return () => {
		activeProfile = savedProfile;
		dirs = savedDirs;
		preProfileAgentDirEnv = savedPreProfileAgentDirEnv;
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

/** Activate a named profile. Passing undefined or "default" returns to the default profile. */
export function setProfile(profile: string | undefined): void {
	const next = normalizeProfileName(profile);
	if (next && !activeProfile) {
		// First activation of a named profile in this process: snapshot the
		// current PI_CODING_AGENT_DIR so a later reset can restore the user's
		// explicit override. Subsequent profile switches keep the original
		// snapshot — the "pre-profile" baseline is the state before profiles
		// entered the picture, not the state between two activations.
		preProfileAgentDirEnv = resolvePreProfileAgentDir(
			undefined,
			process.env.PI_CODING_AGENT_DIR,
			readPiProfileFromEnvSafe(),
		);
	}
	activeProfile = next;
	if (activeProfile) {
		dirs = new DirResolver({ profile: activeProfile, agentDirOverride: preProfileAgentDirEnv });
		process.env.OMP_PROFILE = activeProfile;
		process.env.PI_PROFILE = activeProfile;
		process.env.PI_CODING_AGENT_DIR = dirs.agentDir;
	} else {
		for (const key of PROFILE_ENV_KEYS) {
			delete process.env[key];
		}
		if (preProfileAgentDirEnv === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = preProfileAgentDirEnv;
		}
		dirs = new DirResolver({ agentDirOverride: preProfileAgentDirEnv });
	}
}

/** Get the active named profile. Undefined means the default profile. */
export function getActiveProfile(): string | undefined {
	return activeProfile;
}

/**
 * The named profile whose config root holds `filePath` (`~/.omp/profiles/<name>/…`); undefined for the
 * default profile's files, paths outside the config root, and directory names that are no valid profile.
 */
export function profileOwningPath(filePath: string): string | undefined {
	const relative = path.relative(path.join(getBaseConfigRoot(), "profiles"), path.resolve(filePath));
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	const segments = relative.split(path.sep);
	if (segments.length < 2) return undefined;
	try {
		return normalizeProfileName(segments[0]);
	} catch {
		return undefined;
	}
}

/** Resolve the config root that backs a profile without activating it. */
export function getProfileRootDir(profile: string | undefined): string {
	return getProfileConfigRoot(normalizeProfileName(profile));
}
/** Get the agent config directory (~/.omp/agent). */
export function getAgentDir(): string {
	return dirs.agentDir;
}

/** Get the project-local config directory (.omp). */
export function getProjectAgentDir(cwd: string = getProjectDir()): string {
	return path.join(cwd, CONFIG_DIR_NAME);
}

// =============================================================================
// Config-root subdirectories (~/.omp/*)
// =============================================================================

/** Get the reports directory (~/.omp/reports). */
export function getReportsDir(): string {
	return dirs.rootSubdir("reports", "state");
}

/** Get the debug signal directory (~/.omp/debug): `omp debug` request and result files, keyed by pid. */
export function getDebugSignalDir(): string {
	return dirs.rootSubdir("debug", "state");
}

/**
 * Get the self-update state directory (~/.omp/update): the background
 * auto-update's status file and worker log, and the lock that keeps two
 * installs (`omp update`, auto-update) from running at once.
 */
export function getUpdateStateDir(): string {
	return dirs.rootSubdir("update", "state");
}

/**
 * Return a per-user directory (`<tmpdir>/<prefix>-<uid>`) under the OS temp dir
 * so `bun test` state never collides across accounts sharing `/tmp`.
 */
export function getTestTempDir(prefix: string): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
	return path.join(os.tmpdir(), `${prefix}-${uid}`);
}

/**
 * Get the logs directory (~/.omp/logs). `bun test` processes get
 * `<tmpdir>/omp-test-logs-<uid>` instead, so suites never write into the
 * developer's real logs; the uid suffix
 * keeps users of a shared `/tmp` from owning each other's directory.
 */
export function getLogsDir(): string {
	if (isBunTestRuntime()) {
		return getTestTempDir("omp-test-logs");
	}
	return dirs.logDirectory(isCompanyOffline());
}

export type LogService = "omp" | "daemon";

export interface RuntimeLogSource {
	profile?: string;
	offline: boolean;
}

/** An exact session path already recorded in the profile's persistent registry. */
export interface RegisteredLogSession {
	key: string;
	digest: string;
}

export function getRegisteredSessionLogsDir(sessions: string, configRoot: string): string {
	const rootId = Bun.CryptoHasher.hash("sha256", path.resolve(configRoot), "hex").slice(0, 32);
	return path.join(sessions, ".omp-logs", rootId, "logs");
}

async function registeredLogSessionDirectory(resolver: DirResolver, session: RegisteredLogSession): Promise<string> {
	const invalid = () => new Error("Cannot verify the registered session location for error logs");
	if (!/^[0-9a-f]{7}$/.test(session.key) || !/^[0-9a-f]{64}$/.test(session.digest)) throw invalid();
	const marker = resolver.agentSubdir(undefined, path.join("custom-session-files", session.key), "state");
	const entry = await fs.promises.lstat(marker);
	const uid = process.geteuid?.();
	const maxSize = 16 * 1024;
	if (!entry.isFile() || (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o022) !== 0))) throw invalid();
	const handle = await fs.promises.open(
		marker,
		fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
	);
	try {
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.dev !== entry.dev ||
			stat.ino !== entry.ino ||
			stat.size > maxSize ||
			(uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))
		)
			throw invalid();
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		if (length !== stat.size) throw invalid();
		const bytes = buffer.subarray(0, length);
		const file = bytes.toString("utf8");
		if (
			!path.isAbsolute(file) ||
			hashPath(file) !== session.key ||
			Bun.CryptoHasher.hash("sha256", bytes, "hex") !== session.digest
		)
			throw invalid();
		return fs.promises.realpath(path.dirname(file));
	} finally {
		await handle.close();
	}
}

export function runtimeLogSource(): RuntimeLogSource {
	return { profile: activeProfile, offline: isCompanyOffline() };
}

export function runtimeLogFilename(level: LogLevel, service: LogService): string {
	return `${level}_${service}.log`;
}

/** The daemon may serve another profile whose migrated XDG directories live on a slow mount. */
async function logProfileResolver(profile: string | undefined): Promise<DirResolver> {
	if (profile === activeProfile) return dirs;
	const existingXdgRoots = new Set<string>();
	if ((process.platform === "linux" || process.platform === "darwin") && !resolveConfigRootOverride()) {
		await Promise.all(
			["XDG_DATA_HOME", "XDG_STATE_HOME"].map(async key => {
				const base = process.env[key];
				if (!base) return;
				const candidate = profile ? path.join(base, APP_NAME, "profiles", profile) : path.join(base, APP_NAME);
				try {
					await fs.promises.access(candidate);
					existingXdgRoots.add(candidate);
				} catch {
					// Same fallback as an unmigrated or inaccessible XDG root at startup.
				}
			}),
		);
	}
	return new DirResolver({ profile, agentDirOverride: preProfileAgentDirEnv, existingXdgRoots });
}

export interface RuntimeLogPaths {
	directory: string;
	fallback?: string;
	sessionFallback?: true;
	/** The resolver created these directories without recreating an absent session tree. */
	sessionDirectory?: true;
}

/** Resolve on the daemon, never accept a destination path from a client. */
export async function runtimeLogPaths(
	source: RuntimeLogSource,
	level: LogLevel,
	registeredSession?: RegisteredLogSession,
	sessionOnly = false,
): Promise<RuntimeLogPaths> {
	const profile = normalizeProfileName(source.profile);
	if (isBunTestRuntime()) {
		const root = getLogsDir();
		return { directory: profile ? path.join(root, "profiles", profile) : root };
	}
	const resolver = await logProfileResolver(profile);
	const persistent = resolver.rootSubdir("logs");
	if (source.offline && level === "error") {
		const sessions = registeredSession
			? await registeredLogSessionDirectory(resolver, registeredSession)
			: resolver.agentSubdir(undefined, "sessions", "data");
		if (!registeredSession) await fs.promises.mkdir(sessions, { recursive: true, mode: 0o700 });
		const sessionStat = await fs.promises.stat(sessions);
		if (process.platform === "linux" && (await fs.promises.statfs(sessions)).type === 0x01021994) {
			throw new Error("Cannot persist error logs on tmpfs");
		}
		// A mount or junction at sessions/ may put it on another volume than its parent.
		const sessionVolume =
			process.platform === "win32" ? path.parse(await fs.promises.realpath(sessions)).root.toLowerCase() : undefined;
		const sameDisk = async (directory: string, stat: fs.Stats) =>
			stat.isDirectory() &&
			stat.dev === sessionStat.dev &&
			(sessionVolume === undefined ||
				path.parse(await fs.promises.realpath(directory)).root.toLowerCase() === sessionVolume);
		const usable = async (directory: string): Promise<boolean> => {
			let existing: fs.Stats | undefined;
			try {
				existing = await fs.promises.lstat(directory);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			if (existing) return sameDisk(directory, existing);

			// Do not create a missing log directory on a known unrelated volume.
			for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
				try {
					if (!(await sameDisk(parent, await fs.promises.stat(parent)))) return false;
					break;
				} catch (error) {
					if (!isEnoent(error) || parent === path.dirname(parent)) throw error;
				}
			}
			await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
			return sameDisk(directory, await fs.promises.lstat(directory));
		};
		if (!sessionOnly && (await usable(persistent).catch(() => false))) {
			return { directory: persistent, sessionFallback: true };
		}
		if (registeredSession) {
			const directory = getRegisteredSessionLogsDir(sessions, resolver.configRoot);
			let entry = sessions;
			// Check each component before descending; never mkdir through a link out of the session tree.
			for (const component of path.relative(sessions, directory).split(path.sep)) {
				entry = path.join(entry, component);
				try {
					await fs.promises.mkdir(entry, { mode: 0o700 });
				} catch (error) {
					if (!isEexist(error)) throw error;
				}
				if (!(await sameDisk(entry, await fs.promises.lstat(entry)))) {
					throw new Error("Cannot verify session volume for error logs");
				}
			}
			if (path.relative(directory, await fs.promises.realpath(directory))) {
				throw new Error("Cannot verify session volume for error logs");
			}
			return { directory, sessionDirectory: true };
		}
		const directory = path.join(sessions, "logs");
		if (!(await usable(directory))) throw new Error("Cannot verify session volume for error logs");
		return { directory };
	}
	const directory = resolver.logDirectory(source.offline);
	return source.offline && process.platform === "linux" && directory !== persistent
		? { directory, fallback: persistent }
		: { directory };
}

/** Reading diagnostics must not create directories, including when the session disk is offline. */
export async function getRuntimeLogDirs(): Promise<string[]> {
	if (isBunTestRuntime()) return [getLogsDir()];
	const offline = isCompanyOffline();
	const primary = dirs.logDirectory(offline, "read-only");
	if (!offline) return [primary];
	return [...new Set([primary, dirs.rootSubdir("logs"), path.join(getSessionsDir(), "logs")])];
}

/** Local-timezone `YYYY-MM-DD` day key. */
export function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Get the plugins directory (~/.omp/plugins or its XDG equivalent).
 *
 * No-arg form (production callers) goes through the XDG-aware DirResolver so
 * reads and writes always agree. The optional `home` parameter is for test
 * isolation: when it differs from `os.homedir()` it short-circuits the resolver
 * and returns `<home>/<configDir>/plugins` so tests with a temp HOME get a
 * deterministic path. Passing `os.homedir()` explicitly is identical to the
 * no-arg form — XDG semantics are preserved.
 */
export function getPluginsDir(home?: string): string {
	if (home !== undefined && home !== RESOLVER_HOME) {
		return path.join(home, getConfigDirName(), "plugins");
	}
	return dirs.rootSubdir("plugins", "data");
}

/** Where npm installs packages (~/.omp/plugins/node_modules). */
export function getPluginsNodeModules(home?: string): string {
	return path.join(getPluginsDir(home), "node_modules");
}

/** Plugin manifest (~/.omp/plugins/package.json). */
export function getPluginsPackageJson(home?: string): string {
	return path.join(getPluginsDir(home), "package.json");
}

/** Plugin lock file (~/.omp/plugins/omp-plugins.lock.json). */
export function getPluginsLockfile(home?: string): string {
	return path.join(getPluginsDir(home), "omp-plugins.lock.json");
}

/** Get the remote mount directory (~/.omp/remote). */
export function getRemoteDir(): string {
	return dirs.rootSubdir(REMOTE_SUBDIR, "data");
}

/**
 * Expand a leading `~` and require an absolute result. Returns `undefined` for
 * empty/whitespace input or a path that is still relative after expansion.
 *
 * Worktree bases and the natives directory are process-global: a worktree base
 * is consumed by both creation (PR checkout, task isolation) and cleanup
 * (`omp worktree`), and every launch extracts or loads the native addon from
 * the same natives directory. A relative value would resolve against whatever
 * cwd happened to launch `omp`, so those readers could disagree — we refuse it
 * rather than silently bind it to cwd.
 */
function resolveAbsoluteDir(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	let p = trimmed;
	if (p === "~") p = os.homedir();
	else if (p.startsWith("~/") || p.startsWith("~\\")) p = os.homedir() + p.slice(1);
	return path.isAbsolute(p) ? path.normalize(p) : undefined;
}

let worktreesDirOverride: string | undefined;

/**
 * Relocate the base directory for agent-managed worktrees (PR checkouts, task
 * isolation, and `omp worktree` cleanup all read the same base). Driven by the
 * `worktree.base` setting in coding-agent; pass `undefined`/empty to clear and
 * fall back to `OMP_WORKTREE_DIR` or the `~/.omp/wt` default.
 *
 * `~` is expanded and a relative path is rejected (see {@link resolveAbsoluteDir}).
 * Returns the absolute path that took effect, or `undefined` if the input was
 * cleared or rejected — callers can warn on a non-empty input that returns
 * `undefined`.
 */
export function setWorktreesDir(dir: string | undefined): string | undefined {
	worktreesDirOverride = resolveAbsoluteDir(dir);
	return worktreesDirOverride;
}

/**
 * Get the agent-managed worktrees directory. Resolution order: the
 * `OMP_WORKTREE_DIR` env var, then the {@link setWorktreesDir} override (the
 * `worktree.base` setting), then the `~/.omp/wt` default. The env var and the
 * override are both `~`-expanded and must be absolute; a relative value is
 * ignored and resolution falls through.
 */
export function getWorktreesDir(): string {
	return (
		resolveAbsoluteDir(process.env.OMP_WORKTREE_DIR) ??
		worktreesDirOverride ??
		dirs.rootSubdir(WORKTREES_SUBDIR, "data")
	);
}

/** Get the SSH control socket directory (~/.omp/ssh-control). */
export function getSshControlDir(): string {
	return dirs.rootSubdir("ssh-control", "state");
}

/** Get the remote host info directory (~/.omp/remote-host). */
export function getRemoteHostDir(): string {
	return dirs.rootSubdir("remote-host", "data");
}

/** Get the managed Python venv directory (~/.omp/python-env). */
export function getPythonEnvDir(): string {
	return dirs.rootSubdir("python-env", "data");
}

/** Get managed Ghidra installs, JDK, PyGhidra venv and Gradle cache (~/.omp/ghidra). */
export function getGhidraDir(): string {
	return dirs.rootSubdir("ghidra", "data");
}

/** Get the shared Python gateway state directory (~/.omp/agent/python-gateway; XDG default: $XDG_STATE_HOME/omp/python-gateway). */
export function getPythonGatewayDir(): string {
	return dirs.agentSubdir(undefined, "python-gateway", "state");
}

/** Get the managed Antigravity CLI directory (~/.omp/antigravity-cli): the `agy` binary and its isolated state. */
export function getAntigravityCliDir(): string {
	return dirs.rootSubdir("antigravity-cli", "data");
}

/** Get the puppeteer sandbox directory (~/.omp/puppeteer). */
export function getPuppeteerDir(): string {
	return dirs.rootSubdir("puppeteer", "cache");
}

/** Location of the installed Chromium executable; never use a possibly noexec runtime cache. */
export function getManagedChromiumDir(): string {
	return path.join(dirs.rootDirs.cache, "puppeteer");
}

/**
 * Get where the WebKit browser engine's host executable is installed: `ABHost` (`ABHost.exe` on Windows)
 * in the ABKit engine directory `~/.o2/lib/abkit`. The location is shared with Tern, so it is outside omp's
 * own directories.
 */
export function getWebKitHostPath(platform: NodeJS.Platform = process.platform): string {
	return path.join(os.homedir(), ".o2", "lib", "abkit", platform === "win32" ? "ABHost.exe" : "ABHost");
}

/** Get the browser relay extension install directory (~/.omp/browser-relay). */
export function getBrowserRelayDir(): string {
	return dirs.rootSubdir("browser-relay", "data");
}

/** Get the install registry shared by every omp profile and browser. */
export function getBrowserRelayInstallRegistryFile(): string {
	return dirs.baseRootSubdir(path.join("browser-relay", "installs.json"));
}

/** Get the profile root for Chromium browsers the browser tool spawns via `app.path` (~/.omp/browser-profiles). */
export function getBrowserProfilesDir(): string {
	return dirs.rootSubdir("browser-profiles", "state");
}

/** Get DOCS_RS cache directory () */
export function getDocsRsCacheDir(): string {
	return dirs.rootSubdir("webcache", "cache");
}

/** Get the auto-QA grievances SQLite database path (~/.omp/autoqa.db; XDG: $XDG_DATA_HOME/omp/autoqa.db). */
export function getAutoQaDbPath(): string {
	return dirs.rootSubdir("autoqa.db", "data");
}
/**
 * Stable 7-character hex digest of an absolute filesystem path.
 *
 * Used to pack the project identity into a single short fs-safe segment
 * (e.g. PR-checkout and task-isolation worktree dirs under `~/.omp/wt/`).
 * Bun.hash is non-cryptographic — collision space is ~2^28, which is fine
 * for naming a handful of repos on a single machine. Same input on the
 * same Bun runtime yields the same output.
 */
export function hashPath(absPath: string): string {
	return Bun.hash(path.resolve(absPath)).toString(16).padStart(16, "0").slice(-7);
}

/** Get the path to a single worktree directory (~/.omp/wt/<segment>). */
export function getWorktreeDir(segment: string): string {
	return path.join(getWorktreesDir(), segment);
}

/**
 * Get the GitHub view cache database path (~/.omp/cache/github-cache.db).
 * Honors the `OMP_GITHUB_CACHE_DB` env var when set so tests can isolate the
 * cache file without touching the rest of the config root.
 */
export function getGithubCacheDbPath(): string {
	const override = process.env.OMP_GITHUB_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "github-cache.db"), "cache");
}
/**
 * Get the conventional commit inference cache database path (~/.omp/cache/commit-inference.db).
 * Honors `OMP_COMMIT_CACHE_DB` so tests and operators can isolate the cache.
 */
export function getCommitCacheDbPath(): string {
	const override = process.env.OMP_COMMIT_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "commit-inference.db"), "cache");
}

/**
 * Get the judgment answer cache database path (~/.omp/cache/judgment-cache.db).
 * Honors `OMP_JUDGMENT_CACHE_DB` so tests and operators can isolate the cache.
 */
export function getJudgmentCacheDbPath(): string {
	const override = process.env.OMP_JUDGMENT_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "judgment-cache.db"), "cache");
}

/** Get the legacy Pi extension parse cache database path. */
export function getLegacyPiExtensionCacheDbPath(): string {
	return dirs.rootSubdir(path.join("cache", "legacy-pi-extension-cache.db"), "cache");
}

/**
 * Get the encrypted auth-broker snapshot cache path (~/.omp/cache/auth-broker-snapshot.enc).
 * Honors the `OMP_AUTH_BROKER_SNAPSHOT_CACHE` env var when set so tests and
 * operators can isolate or relocate the cache file.
 *
 * The snapshot is credential material: it keeps its persistent config or XDG
 * cache location even when intranet mode moves runtime caches to shared memory.
 */
export function getAuthBrokerSnapshotCachePath(): string {
	const override = process.env.OMP_AUTH_BROKER_SNAPSHOT_CACHE;
	if (override) return override;
	return path.join(dirs.rootDirs.cache, "cache", "auth-broker-snapshot.enc");
}

/**
 * Get the cached OpenAI Codex client version record
 * (~/.omp/agent/codex-client-version.json; XDG default: $XDG_CACHE_HOME/omp/codex-client-version.json).
 * It is a refetchable cache, not config, so it belongs under the cache dir.
 */
export function getCodexClientVersionPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "codex-client-version.json", "cache");
}

/** Get the commit-author avatar cache directory (~/.omp/cache/avatars). */
export function getAvatarCacheDir(): string {
	return dirs.rootSubdir(path.join("cache", "avatars"), "cache");
}

/** Get the directory holding the `bun` stub a compiled omp appends to its JS eval kernel's PATH (~/.omp/cache/bun-stub). */
export function getBunStubDir(): string {
	// Executable helpers stay off /dev/shm, which may be mounted noexec.
	return path.join(dirs.rootDirs.cache, "cache", "bun-stub");
}

/** Get the local FastEmbed model cache directory (~/.omp/cache/fastembed). */
export function getFastembedCacheDir(): string {
	return dirs.rootSubdir(path.join("cache", "fastembed"), "cache");
}

/** Get the on-demand fastembed runtime install root (~/.omp/cache/fastembed-runtime). */
export function getFastembedRuntimeDir(): string {
	return path.join(dirs.rootDirs.cache, "cache", "fastembed-runtime");
}

/**
 * Get the directory the native addon loads downloaded tree-sitter wasm grammars
 * from (`<natives dir>/grammars`, ~/.omp/natives/grammars). The natives loader
 * configures the addon with the same path.
 */
export function getNativeGrammarsDir(): string {
	const override = resolveAbsoluteDir(process.env.PI_NATIVES_DIR);
	return override ? path.join(override, "grammars") : dirs.rootSubdir(path.join("natives", "grammars"), "cache");
}

/** Get the natives directory. PI_NATIVES_DIR overrides the usual cache root; relative values are ignored. */
export function getNativesDir(): string {
	return resolveAbsoluteDir(process.env.PI_NATIVES_DIR) ?? dirs.rootSubdir("natives", "cache");
}

/** Get the stats database path (~/.omp/stats.db; intranet: /dev/shm/omp-<uid>/stats.db). */
export function getStatsDbPath(): string {
	return dirs.rootSubdir("stats.db", dirs.cacheRoot ? "cache" : "data");
}

/** Identify the persistent config and session directories behind an intranet stats store. */
export function getStatsStorageScope(): string {
	const scope = JSON.stringify([getConfigRootDir(), getSessionsDir()]);
	return new Bun.CryptoHasher("sha256").update(scope).digest("hex");
}

const SNAPCOMPACT_SAVINGS_JOURNAL = "snapcompact-savings.jsonl";

function snapcompactSavingsScopeDir(): string {
	return `stats-${getStatsStorageScope()}`;
}

export function getSnapcompactSavingsJournalPath(): string {
	// This journal cannot be rebuilt from the transcripts. Keep new savings on disk.
	return process.platform === "linux" && isCompanyOffline()
		? dirs.rootSubdir(path.join(snapcompactSavingsScopeDir(), SNAPCOMPACT_SAVINGS_JOURNAL))
		: dirs.rootSubdir(SNAPCOMPACT_SAVINGS_JOURNAL, "data");
}

export function getSnapcompactSavingsJournalReadPaths(): { journals: readonly string[]; legacyShared?: string } {
	const primary = getSnapcompactSavingsJournalPath();
	if (process.platform !== "linux") return { journals: [primary] };

	const scope = snapcompactSavingsScopeDir();
	const journals = new Set([
		primary,
		dirs.rootSubdir(path.join(scope, SNAPCOMPACT_SAVINGS_JOURNAL)),
		dirs.rootSubdir(SNAPCOMPACT_SAVINGS_JOURNAL),
		dirs.rootSubdir(SNAPCOMPACT_SAVINGS_JOURNAL, "data"),
	]);
	// Older intranet runs wrote to shared memory. Read what still survives there
	// even after switching to normal mode, without using it for new writes.
	const shared = resolveCacheRoot(activeProfile, true, "read-only");
	if (!shared) return { journals: [...journals] };
	const scopedShared = resolveRuntimeCachePath(shared, scope, "", "read-only");
	if (scopedShared) journals.add(path.join(scopedShared, SNAPCOMPACT_SAVINGS_JOURNAL));
	return { journals: [...journals], legacyShared: path.join(shared, SNAPCOMPACT_SAVINGS_JOURNAL) };
}

/** Get the autoresearch state directory (~/.omp/autoresearch). */
export function getAutoresearchDir(): string {
	return dirs.rootSubdir("autoresearch", "state");
}

/** Get the per-project autoresearch state directory (~/.omp/autoresearch/<encoded-project>). */
export function getAutoresearchProjectDir(encodedProject: string): string {
	return path.join(getAutoresearchDir(), encodedProject);
}

/** Get the per-project autoresearch SQLite database path (~/.omp/autoresearch/<encoded-project>.db). */
export function getAutoresearchDbPath(encodedProject: string): string {
	return path.join(getAutoresearchDir(), `${encodedProject}.db`);
}

/** Get the per-run artifact directory (~/.omp/autoresearch/<encoded-project>/runs/<runId>). */
export function getAutoresearchRunDir(encodedProject: string, runId: number): string {
	return path.join(getAutoresearchProjectDir(encodedProject), "runs", String(runId).padStart(4, "0"));
}

/** Get the security-analysis state directory (~/.omp/security). */
export function getSecurityDir(): string {
	return dirs.rootSubdir("security", "state");
}

/** Get one project's security-analysis state directory (~/.omp/security/<project-key>). */
export function getSecurityProjectDir(projectKey: string): string {
	return path.join(getSecurityDir(), projectKey);
}

// =============================================================================
// Agent subdirectories (~/.omp/agent/*)
// =============================================================================

/** Get the path to agent.db (SQLite database for settings and auth storage). */
export function getAgentDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "agent.db", "data");
}

/** Get the default profile's effective directory for configuration, even from a named profile. */
export function getDefaultProfileAgentDir(): string {
	return dirs.defaultAgentDir;
}

/** Named profiles share model logins, but not their agent database or explicit SDK stores. */
export function getProfileCredentialDbPath(agentDir = getAgentDir()): string {
	if (!activeProfile || agentDir !== dirs.agentDir) return getAgentDbPath(agentDir);
	return path.join(dirs.defaultAgentDataDir, "agent.db");
}

/** Get the last-seen-changelog-version marker file (~/.omp/agent/last-changelog-version). */
export function getLastChangelogVersionPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "last-changelog-version", "state");
}

/** Get the acknowledged-changed-defaults state file (~/.omp/agent/seen-defaults.json). */
export function getSeenDefaultsPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "seen-defaults.json", "state");
}

/**
 * Get the foreign config review marker (~/.omp/agent/foreign-config-reviewed; XDG default:
 * $XDG_STATE_HOME/omp/foreign-config-reviewed). Copies a legacy agent-dir marker to the XDG
 * path on first resolve, so a review answered before enabling XDG is not asked again.
 */
export function getForeignConfigReviewedPath(agentDir?: string): string {
	const marker = dirs.agentSubdir(agentDir, "foreign-config-reviewed", "state");
	adoptLegacyFile(path.join(agentDir ?? dirs.agentDir, "foreign-config-reviewed"), marker);
	return marker;
}

/** Get the path to history.db (SQLite database for session history). */
export function getHistoryDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "history.db", "data");
}

/** Get the path to transcripts.db (full-text index of session transcripts). */
export function getTranscriptIndexDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "transcripts.db", "data");
}

/**
 * Get the CPU sampling directory (~/.omp/agent/perf; XDG default: $XDG_STATE_HOME/omp/perf): the
 * per-process sampling WALs `dev.perfSampling` writes and the `perf.db` the daemon drains them into.
 */
export function getPerfDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "perf", "state");
}

/** Get the path to models.db (model cache database). */
export function getModelDbPath(agentDir?: string): string {
	// Intranet mode keeps the model catalog in the private shared-memory cache;
	// ordinary and XDG installs keep their previous persistent data path.
	return dirs.agentSubdir(agentDir, "models.db", dirs.cacheRoot ? "cache" : "data");
}

/**
 * Get the agent cache root (~/.omp/agent/cache; XDG default: $XDG_CACHE_HOME/omp/cache).
 * Regenerable per-agent files go under a feature-named subdirectory of it.
 */
export function getAgentCacheDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "cache", "cache");
}

/** Resolve the whole regenerable cache subdirectory, not just the common parent. */
export function getAgentCacheSubdir(subdir: string): string {
	return dirs.agentSubdir(undefined, path.join("cache", subdir), "cache");
}

/** Whether an intranet cache was already redirected to persistent storage when resolved. */
export function isInitialIntranetFallbackPath(target: string): boolean {
	return dirs.isInitialIntranetFallbackPath(target);
}

/** Get the models catalog copy kept between sessions (~/.omp/agent/cache/models-catalog.bin; XDG default: $XDG_CACHE_HOME/omp/cache/models-catalog.bin). */
export function getModelCatalogCachePath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "models-catalog.bin");
}

/** Get the tiny title model cache directory (~/.omp/agent/cache/tiny-models; XDG default: $XDG_CACHE_HOME/omp/cache/tiny-models). */
export function getTinyModelsCacheDir(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "tiny-models");
}

/** Get the persistent speech runtime install root (a sibling of the model cache on disk). */
export function getSttRuntimeDir(): string {
	return dirs.persistentAgentCacheSubdir(path.join("cache", "stt-runtime"));
}

/** Get the document conversion cache directory (~/.omp/agent/cache/document-conversions; XDG default: $XDG_CACHE_HOME/omp/cache/document-conversions). */
export function getDocumentConversionCacheDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, path.join("cache", "document-conversions"), "cache");
}
/** Get the composer speculative cache database (~/.omp/agent/cache/composer.db; XDG default: $XDG_CACHE_HOME/omp/cache/composer.db). */
export function getComposerCacheDbPath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "composer.db");
}

/** Get the parsed task-agent cache (~/.omp/agent/cache/task-agents.bin; XDG default: $XDG_CACHE_HOME/omp/cache/task-agents.bin). */
export function getTaskAgentsCachePath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "task-agents.bin");
}

/** Get the skill descriptions database (~/.omp/agent/skill-descriptions.db; XDG default: $XDG_DATA_HOME/omp/skill-descriptions.db). */
export function getSkillDescriptionsDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "skill-descriptions.db", "data");
}
/** Get the text-predict engine state directory (~/.omp/agent/predict/<method>; XDG default: $XDG_DATA_HOME/omp/predict/<method>). Adopts legacy engine state on first XDG resolution. */
export function getPredictStateDir(agentDir: string | undefined, method: string): string {
	const subdir = path.join("predict", method);
	const stateDir = dirs.agentSubdir(agentDir, subdir, "data");
	adoptLegacyDir(path.join(agentDir ?? dirs.agentDir, subdir), stateDir);
	return stateDir;
}

/** Get the sessions directory (~/.omp/agent/sessions). */
export function getSessionsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "sessions", "data");
}

/** Get the content-addressed blob store directory (~/.omp/agent/blobs). */
export function getBlobsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "blobs", "data");
}

/** Get the custom themes directory (~/.omp/agent/themes). */
export function getCustomThemesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "themes");
}

/** Get the slash commands directory (~/.omp/agent/commands). */
export function getCommandsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "commands");
}

/** Get the prompts directory (~/.omp/agent/prompts). */
export function getPromptsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "prompts");
}

/** Get the user-level Python modules directory (~/.omp/agent/modules). */
export function getAgentModulesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "modules");
}

/** Get the memories directory (~/.omp/agent/memories). */
export function getMemoriesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "memories", "state");
}

/** Get the terminal sessions directory (~/.omp/agent/terminal-sessions). */
export function getTerminalSessionsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "terminal-sessions", "state");
}

/**
 * Get the persistent registry of custom session files
 * (~/.omp/agent/custom-session-files). Each `--session-dir`/`--session`
 * transcript is recorded here as one marker file so storage GC can scan its
 * exact path after its terminal breadcrumb is overwritten by a later session.
 */
export function getCustomSessionFilesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "custom-session-files", "state");
}

/** Get the crash log path (~/.omp/agent/omp-crash.log). */
export function getCrashLogPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "omp-crash.log", "state");
}

/** Get the debug log path (~/.omp/agent/omp-debug.log). */
export function getDebugLogPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, `${APP_NAME}-debug.log`, "state");
}

/**
 * Best-effort one-time copy of a legacy config-root file to its redirected XDG
 * location. Existing installs that enable XDG after the file was created keep
 * their data (e.g. a placeholder key whose loss would break deobfuscation of
 * persisted transcripts). The legacy file is left in place for older omp
 * versions sharing the profile.
 */
function adoptLegacyFile(legacyPath: string, targetPath: string): void {
	if (targetPath === legacyPath) return;
	try {
		if (fs.existsSync(targetPath) || !fs.existsSync(legacyPath)) return;
		fs.mkdirSync(path.dirname(targetPath), { recursive: true });
		fs.copyFileSync(legacyPath, targetPath, fs.constants.COPYFILE_EXCL);
	} catch {
		// Opportunistic: a copy race or unwritable XDG dir falls back to a fresh
		// file at the new path — the pre-adoption behavior.
	}
}

/**
 * Best-effort one-time copy of a legacy directory to its redirected XDG
 * location, so learned state survives enabling XDG. The copy is staged next to
 * the target and renamed into place, so a reader never sees a partial tree and
 * a concurrent adopter cannot clobber a finished one. The legacy directory is
 * left in place for older omp versions sharing the profile.
 */
function adoptLegacyDir(legacyPath: string, targetPath: string): void {
	if (targetPath === legacyPath) return;
	const staging = `${targetPath}.adopt-${process.pid}`;
	try {
		if (fs.existsSync(targetPath) || !fs.statSync(legacyPath, { throwIfNoEntry: false })?.isDirectory()) return;
		fs.mkdirSync(path.dirname(targetPath), { recursive: true });
		fs.rmSync(staging, { recursive: true, force: true });
		fs.cpSync(legacyPath, staging, { recursive: true });
		fs.renameSync(staging, targetPath);
	} catch {
		// Opportunistic: a lost race or unwritable XDG dir falls back to fresh
		// state at the new path — the pre-adoption behavior.
		fs.rmSync(staging, { recursive: true, force: true });
	}
}

/** Get the secret placeholder key path, adopting a legacy key on first XDG resolution unless only reading. */
export function getSecretPlaceholderKeyPath(adoptLegacy = true): string {
	const keyPath = dirs.agentSubdir(undefined, "secret-placeholder.key", "state");
	if (adoptLegacy) adoptLegacyFile(path.join(dirs.agentDir, "secret-placeholder.key"), keyPath);
	return keyPath;
}

/** Runtime directory of the single per-user omp daemon (~/.omp/run/daemon; XDG default: $XDG_STATE_HOME/omp/run/daemon). Shared across profiles; holds its socket, token, sqlite store and unit logs. */
export function getDaemonDir(): string {
	return dirs.baseRootSubdir(path.join("run", "daemon"), "state");
}

/** Get the per-project runtime directory (~/.omp/run/daemons/<hash>; XDG default: $XDG_STATE_HOME/omp/run/daemons/<hash>). */
export function getDaemonRuntimeDir(projectDir: string): string {
	const key = Bun.hash.wyhash(path.resolve(projectDir)).toString(16).padStart(16, "0");
	return path.join(dirs.rootSubdir(path.join("run", "daemons"), "state"), key);
}

/** Get the marketplaces registry path (~/.omp/marketplaces.json; XDG default: $XDG_DATA_HOME/omp/marketplaces.json). Adopts a legacy registry on first XDG resolution. */
export function getMarketplacesRegistryPath(): string {
	const registryPath = dirs.rootSubdir("marketplaces.json", "data");
	adoptLegacyFile(path.join(dirs.configRoot, "marketplaces.json"), registryPath);
	return registryPath;
}

// =============================================================================
// Project subdirectories (.omp/*)
// =============================================================================

/** Get the project-level Python modules directory (.omp/modules). */
export function getProjectModulesDir(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "modules");
}

/** Get the project-level prompts directory (.omp/prompts). */
export function getProjectPromptsDir(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "prompts");
}

/** Get the project-level plugin overrides path (.omp/plugin-overrides.json). */
export function getProjectPluginOverridesPath(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "plugin-overrides.json");
}

// =============================================================================
// MCP config paths
// =============================================================================

/** Get the primary MCP config file path (first candidate). */
export function getMCPConfigPath(scope: "user" | "project", cwd: string = getProjectDir()): string {
	if (scope === "user") {
		return path.join(getAgentDir(), "mcp.json");
	}
	return path.join(getProjectAgentDir(cwd), "mcp.json");
}

/** Get the SSH config file path. */
export function getSSHConfigPath(scope: "user" | "project", cwd: string = getProjectDir()): string {
	if (scope === "user") {
		return path.join(getAgentDir(), "ssh.json");
	}
	return path.join(getProjectAgentDir(cwd), "ssh.json");
}

// =============================================================================
// Install identity
// =============================================================================

let cachedInstallId: string | null = null;

const INSTALL_ID_FILE = "install-id";
/**
 * Application label for usage attribution (`OMP_APP_NAME`), defaulting to
 * `omp`. Embedders that drive omp programmatically (robomp, CI bots, …) set
 * the env var so broker-side per-client burn tracking can answer "what did
 * app X use" instead of folding everything into one install-wide bucket.
 */
export function getAppName(): string {
	const value = process.env.OMP_APP_NAME?.trim();
	return value ? value : "omp";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Persistent per-install UUID stored at `~/.omp/install-id`.
 *
 * Generated lazily on first call and persisted with `O_CREAT|O_EXCL` so
 * concurrent first-call races don't clobber each other (loser re-reads the
 * winner's id). Survives independently of agent state: deleting
 * `~/.omp/agent/` does not regenerate it. Server-side dedup for grievance
 * pushes (and similar telemetry) keys on this id.
 *
 * Anchored to the base config root (`~/.omp/install-id`) regardless of the
 * active profile: install identity is per-install, not per-profile, so every
 * profile shares one id and the global cache stays correct no matter the
 * profile / `getInstallId` call order.
 */
export function getInstallId(): string {
	if (cachedInstallId) return cachedInstallId;
	const filePath = path.join(getBaseConfigRoot(), INSTALL_ID_FILE);

	let observedInvalid = false;
	try {
		const existing = fs.readFileSync(filePath, "utf8").trim();
		if (UUID_RE.test(existing)) {
			cachedInstallId = existing;
			return existing;
		}
		// File present but unparseable — fall through and overwrite below.
		observedInvalid = existing.length > 0;
	} catch {}

	const next = crypto.randomUUID();
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		// If we already saw garbage in the file, unlink first so O_EXCL doesn't
		// trip on it. Ignored if the unlink races against another writer.
		if (observedInvalid) {
			try {
				fs.unlinkSync(filePath);
			} catch {}
		}
		const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		try {
			fs.writeSync(fd, `${next}\n`);
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		// Lost the create race — re-read whatever the winner wrote.
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			try {
				const existing = fs.readFileSync(filePath, "utf8").trim();
				if (UUID_RE.test(existing)) {
					cachedInstallId = existing;
					return existing;
				}
			} catch {}
		}
		// Any other failure: keep the generated id in-memory so the rest of
		// this process has a stable value; future processes will retry.
	}

	cachedInstallId = next;
	return next;
}

/** Test-only: clear cached install id. Never call from production code. */
export function __resetInstallIdCacheForTests(): void {
	cachedInstallId = null;
}
