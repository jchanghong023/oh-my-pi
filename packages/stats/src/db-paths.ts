import * as fs from "node:fs";
import * as path from "node:path";
import {
	getActiveProfile,
	getAutoQaDbPath,
	getConfigRootDir,
	getStatsDbPath,
	getStatsStorageScope,
	intranetFallbackPath,
	isInitialIntranetFallbackPath,
	resolveLinuxPrivateCacheRoot,
} from "@oh-my-pi/pi-utils/dirs";

/** The original data location (including XDG), regardless of cache routing. */
export function persistentStatsDbPath(): string {
	return path.join(path.dirname(getAutoQaDbPath()), "stats.db");
}

export function scopedFilename(): string {
	return `stats-${getStatsStorageScope()}.db`;
}

function ownedEntry(file: string, directory: boolean, optional = false): boolean {
	try {
		const stat = fs.lstatSync(file);
		const permissions = directory ? 0o700 : 0o600;
		return (
			stat.uid === process.geteuid?.() &&
			(directory ? stat.isDirectory() : stat.isFile()) &&
			(directory ? (stat.mode & 0o7777) === permissions : (stat.mode & permissions) === permissions)
		);
	} catch (error) {
		return optional && (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function safeStatsFile(file: string, optional: boolean): boolean {
	return (
		ownedEntry(file, false, optional) &&
		ownedEntry(`${file}-wal`, false, true) &&
		ownedEntry(`${file}-shm`, false, true)
	);
}

/** Use the existing intranet resolver to select the preferred directory; never reopen the old unscoped cache for writes. */
export function preferredStatsDbPath(): string {
	const base = getStatsDbPath();
	if (!intranetFallbackPath(base)) return base;
	const scoped = path.join(path.dirname(base), scopedFilename());
	return safeStatsFile(scoped, true) ? scoped : path.join(getConfigRootDir(), "stats.db");
}

/** An unsafe scoped file or sidecar bypasses the shared directory even when the directory itself is usable. */
export function isStatsFallbackPath(filename: string): boolean {
	if (isInitialIntranetFallbackPath(filename)) return true;
	const persistent = intranetFallbackPath(getStatsDbPath());
	return (
		!!persistent && (filename === persistent || filename === path.join(path.dirname(persistent), scopedFilename()))
	);
}

/** Discover an existing shared-memory DB without creating or changing permissions in ordinary mode. */
function existingSharedStatsDb(filename: string): string | undefined {
	const root = resolveLinuxPrivateCacheRoot();
	if (!root) return;
	try {
		const mount = fs.lstatSync(path.dirname(root));
		if (!mount.isDirectory() || mount.uid !== 0 || ((mount.mode & 0o022) !== 0 && (mount.mode & 0o1000) === 0))
			return;
	} catch {
		return;
	}
	if (!ownedEntry(root, true)) return;
	const profile = getActiveProfile();
	const profiles = path.join(root, "profiles");
	const dir = profile ? path.join(profiles, profile) : root;
	if (profile && (!ownedEntry(profiles, true) || !ownedEntry(dir, true))) return;
	const file = path.join(dir, filename);
	if (safeStatsFile(file, false)) return file;
}

export function legacySharedStatsDbPath(): string | undefined {
	return existingSharedStatsDb("stats.db");
}

/** Reconcile derived rows in all locations where this scope could have committed them. */
export function statsDbPathsForCleanup(): Set<string> {
	const configRoot = getConfigRootDir();
	const scoped = scopedFilename();
	const paths = new Set([
		persistentStatsDbPath(),
		path.join(configRoot, "stats.db"),
		path.join(configRoot, scoped),
		preferredStatsDbPath(),
	]);
	const shared = existingSharedStatsDb(scoped);
	if (shared) paths.add(shared);
	return paths;
}
