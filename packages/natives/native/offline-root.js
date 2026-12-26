/**
 * Native-cache path resolution shared by the loader and tests.
 *
 * The loader runs before `@oh-my-pi/pi-utils` is available (and must not import
 * it), so the rules for `OMP_CONFIG_ROOT`, profiles, XDG and the Linux intranet
 * cache live here. `packages/utils/src/dirs.ts` shares the cache resolver for
 * the rest of the process; `test/natives-dir-config-root.test.ts` pins the two
 * resolutions together.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Config directory name (`~/.omp`) when `PI_CONFIG_DIR` is unset. */
const DEFAULT_CONFIG_DIR_NAME = ".omp";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;
export const LINUX_SHARED_MEMORY_ROOT = "/dev/shm";

function expandDirectory(value) {
	const dir = value?.trim();
	if (!dir) return undefined;
	if (dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")) return os.homedir() + dir.slice(1);
	return dir;
}

/**
 * A fully qualified path: on Windows `path.isAbsolute` also accepts a path
 * rooted on the current drive, which would silently follow the launch drive.
 */
function isFullyQualifiedDir(dir) {
	return path.isAbsolute(dir) && (process.platform !== "win32" || path.parse(dir).root.length > 1);
}

function normalizePersistentRoot(root) {
	const normalized = path.normalize(root);
	return normalized.length > path.parse(normalized).root.length && normalized.endsWith(path.sep)
		? normalized.slice(0, -1)
		: normalized;
}

/**
 * Normalize and validate a profile name. The default profile is `undefined`;
 * invalid and Windows-reserved names throw so a stray export cannot escape the
 * config root.
 */
function normalizeProfileName(profile) {
	const normalized = profile?.trim();
	if (!normalized || normalized === "default") return undefined;
	if (
		normalized === "." ||
		normalized === ".." ||
		normalized.endsWith(".") ||
		!PROFILE_NAME_RE.test(normalized) ||
		WINDOWS_RESERVED_BASENAME_RE.test(normalized)
	) {
		throw new Error(
			`Invalid OMP profile "${profile}". Profile names must match ${PROFILE_NAME_RE.source}, ` +
				`cannot be "." or "..", cannot end with ".", and cannot be a Windows reserved device name ` +
				`(CON, PRN, AUX, NUL, COM0-9, LPT0-9, or any of those with an extension).`,
		);
	}
	return normalized;
}

function safeProfile(profile) {
	try {
		return normalizeProfileName(profile);
	} catch {
		return undefined;
	}
}

/** Expand `~`; keep any absolute value (including a Windows current-drive root). */
function resolveAbsoluteDir(value) {
	const dir = expandDirectory(value);
	return dir && path.isAbsolute(dir) ? path.normalize(dir) : undefined;
}

/** `PI_NATIVES_DIR`, preserving the historical acceptance of a current-drive root. */
function resolveNativesDirOverride() {
	return resolveAbsoluteDir(process.env.PI_NATIVES_DIR);
}

/** Explicit `OMP_CONFIG_ROOT`; relative paths and Windows current-drive roots are ignored. */
export function resolveConfigRootOverride() {
	const dir = expandDirectory(process.env.OMP_CONFIG_ROOT);
	return dir && isFullyQualifiedDir(dir) ? normalizePersistentRoot(dir) : undefined;
}

/** Persistent data root: `OMP_CONFIG_ROOT` or `~/<PI_CONFIG_DIR|.omp>`. */
function resolvePersistentRoot() {
	return (
		resolveConfigRootOverride() ??
		normalizePersistentRoot(path.join(os.homedir(), process.env.PI_CONFIG_DIR || DEFAULT_CONFIG_DIR_NAME))
	);
}

/** Company intranet mode, enabled only by `OMP_OFFLINE` (never the one-shot `--offline`). */
export function offlineFromEnv() {
	const raw = process.env.OMP_OFFLINE?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** Per-user Linux shared-memory root. */
export function resolveLinuxPrivateCacheRoot() {
	if (process.platform !== "linux" || typeof process.getuid !== "function") return undefined;
	return path.join(LINUX_SHARED_MEMORY_ROOT, `omp-${process.getuid()}`);
}

function lstat(directory) {
	try {
		return fs.lstatSync(directory);
	} catch {
		return undefined;
	}
}

/** Create when absent, then require a real directory owned by `uid` with mode 0700. */
function ensurePrivateCacheRoot(directory, uid) {
	let stat = lstat(directory);
	if (!stat) {
		try {
			fs.mkdirSync(directory, { mode: 0o700 });
		} catch (error) {
			if (error?.code !== "EEXIST") return false;
		}
		stat = lstat(directory);
	}
	if (!stat?.isDirectory() || stat.uid !== uid) return false;
	const mode = stat.mode & 0o7777;
	if (mode === 0o700) return true;
	if (mode !== 0o750 && mode !== 0o755) return false;

	// Older installs used 0750 or 0755. Only tighten the same owned directory
	// we inspected, never a link or a path substituted during the operation.
	const matches = entry =>
		entry?.isDirectory() && entry.uid === uid && entry.dev === stat.dev && entry.ino === stat.ino;
	try {
		const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
		try {
			const opened = fs.fstatSync(fd);
			if (!matches(opened)) return false;
			// A concurrent OMP process may already have secured this directory.
			const openedMode = opened.mode & 0o7777;
			if (openedMode === mode) fs.fchmodSync(fd, 0o700);
			else if (openedMode !== 0o700) return false;
			const current = fs.lstatSync(directory);
			return matches(current) && (current.mode & 0o7777) === 0o700;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return false;
	}
}

/** `/dev/shm` must be a real root-owned directory, sticky when others may write. */
function isTrustedSharedMemoryRoot() {
	const stat = lstat(LINUX_SHARED_MEMORY_ROOT);
	if (!stat?.isDirectory() || stat.uid !== 0) return false;
	return (stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0;
}

/**
 * Intranet cache root in `/dev/shm`; named profiles keep the usual layout.
 * Any unsafe or uncreatable level falls back to the persistent root.
 */
export function resolveCacheRoot(profile, offline = offlineFromEnv()) {
	if (!offline) return undefined;
	const root = resolveLinuxPrivateCacheRoot();
	const uid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
	if (!root || uid === undefined || !isTrustedSharedMemoryRoot() || !ensurePrivateCacheRoot(root, uid)) return undefined;
	if (!profile) return root;
	if (safeProfile(profile) !== profile) return undefined;
	const profilesDir = path.join(root, "profiles");
	if (!ensurePrivateCacheRoot(profilesDir, uid)) return undefined;
	const profileRoot = path.join(profilesDir, profile);
	return ensurePrivateCacheRoot(profileRoot, uid) ? profileRoot : undefined;
}

/** Validate an existing descendant of the private profile root before using it as a cache target. */
export function resolveRuntimeCachePath(root, relative, fallback, access = "write") {
	const target = path.join(root, relative);
	const uid = process.geteuid?.();
	let entry = root;
	try {
		for (const part of relative.split(path.sep)) {
			entry = path.join(entry, part);
			const stat = fs.lstatSync(entry);
			const file = entry === target && (part.endsWith(".db") || part.endsWith(".json"));
			if (stat.uid !== uid || (file ? !stat.isFile() : !stat.isDirectory())) return fallback;
			const required = (file ? 0o400 : 0o500) | (access === "read-only" ? 0 : 0o200);
			if ((stat.mode & required) !== required) return fallback;
			if (access !== "write" && (stat.mode & 0o022) !== 0) return fallback;
			if (access === "private-write" && entry === target && (stat.mode & 0o777) !== required) return fallback;
		}
	} catch (error) {
		if (error?.code !== "ENOENT") return fallback;
	}
	return target;
}

/** An existing migrated XDG root for this profile, or `undefined`. */
function resolveXdgRoot(value, profile) {
	if (!value) return undefined;
	try {
		const root = profile ? path.join(value, "omp", "profiles", profile) : path.join(value, "omp");
		return fs.existsSync(root) ? root : undefined;
	} catch {
		return undefined;
	}
}

function activeProfile() {
	return safeProfile(process.env.OMP_PROFILE ?? process.env.PI_PROFILE);
}

/** A path on the Linux shared-memory mount, which may be mounted `noexec`. */
function isSharedMemoryPath(directory) {
	if (process.platform !== "linux") return false;
	const absolute = path.resolve(directory);
	let resolved = absolute;
	// The cache leaf need not exist on first use, but an ancestor can already
	// redirect it through a symlink onto /dev/shm.
	for (let ancestor = absolute; ; ) {
		try {
			const real = fs.realpathSync(ancestor);
			resolved = ancestor === absolute ? real : path.join(real, path.relative(ancestor, absolute));
			break;
		} catch (error) {
			const parent = path.dirname(ancestor);
			if (error?.code !== "ENOENT" || parent === ancestor) break;
			ancestor = parent;
		}
	}
	const root = path.resolve(LINUX_SHARED_MEMORY_ROOT);
	return resolved === root || resolved.startsWith(root + path.sep);
}

/**
 * Persistent natives roots: `nativesDir` additionally serves the WASM grammar
 * directory and may sit on an XDG cache root; `addonCacheDir` keeps the
 * executable addon off the shared-memory mount.
 */
function resolvePersistentNativeDirs(profile) {
	const baseRoot = resolvePersistentRoot();
	const configRoot = profile ? path.join(baseRoot, "profiles", profile) : baseRoot;
	const defaultAgentDir = path.join(configRoot, "agent");
	// A profile owns its derived agent dir; PI_CODING_AGENT_DIR applies only to
	// the default profile, matching the pi-utils resolver.
	const agentOverride = profile ? undefined : process.env.PI_CODING_AGENT_DIR;
	// A profile-derived agent dir inherited from a parent process is not the
	// user's own default-profile override.
	const piProfile = safeProfile(process.env.PI_PROFILE);
	const derivedAgent = piProfile ? path.join(baseRoot, "profiles", piProfile, "agent") : undefined;
	const isDefaultAgent =
		!agentOverride || agentOverride === derivedAgent || path.resolve(agentOverride) === defaultAgentDir;
	const xdgCache =
		(process.platform === "linux" || process.platform === "darwin") &&
		!resolveConfigRootOverride() &&
		isDefaultAgent
			? resolveXdgRoot(process.env.XDG_CACHE_HOME, profile)
			: undefined;

	const nativesDir = path.join(xdgCache ?? configRoot, "natives");
	// `dlopen` reads the addon from this directory, so an XDG cache root on the
	// shared-memory mount (which may be `noexec`) cannot hold it.
	const addonCacheDir =
		xdgCache && !isSharedMemoryPath(nativesDir) ? nativesDir : path.join(configRoot, "natives");
	return {
		nativesDir: process.platform === "linux" && offlineFromEnv() ? path.join(configRoot, "natives") : nativesDir,
		addonCacheDir,
	};
}

/**
 * The platform addon stays on the persistent cache root, since `/dev/shm`
 * may be mounted `noexec`; the WASM grammar cache can use shared memory. An
 * XDG or `PI_NATIVES_DIR` root on that mount therefore serves grammars only.
 */
export function resolveNativeDirs() {
	const override = resolveNativesDirOverride();
	const profile = activeProfile();
	const persistent = resolvePersistentNativeDirs(profile);
	if (override) {
		const addonCacheDir = isSharedMemoryPath(override) ? persistent.addonCacheDir : override;
		return { nativesDir: override, addonCacheDir };
	}

	const cacheRoot = resolveCacheRoot(profile);
	const grammarsDir = cacheRoot
		? resolveRuntimeCachePath(cacheRoot, path.join("natives", "grammars"), path.join(persistent.nativesDir, "grammars"))
		: undefined;
	return {
		nativesDir: grammarsDir ? path.dirname(grammarsDir) : persistent.nativesDir,
		addonCacheDir: persistent.addonCacheDir,
	};
}