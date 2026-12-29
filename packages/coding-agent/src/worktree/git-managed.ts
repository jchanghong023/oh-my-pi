/** Managed linked worktrees and native/task-isolation directories. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getWorktreesDir, isEnoent, isEnotdir, resolveEquivalentPath, withFileLock } from "@oh-my-pi/pi-utils";
import { hasLiveIsolationOwner, ISOLATION_OWNER_FILE, readRetainedMountBackend } from "../task/isolation-ownership";
import { releaseOvnfsCheckout } from "../ovnfs/task-record";
import type { ManagedWorktree } from "./backend";
import { OVNFS_RECORD_DIR } from "./ovnfs-records";

type WorktreeKind = Exclude<ManagedWorktree["kind"], "ovnfs">;
const TASK_ISOLATION_MOUNT_DIRS = ["m", "merged"] as const;

/** Ownership marker in Git's admin directory, never in the user's checkout. */
export function sessionWorktreeMarker(gitDir: string): string {
	return path.join(gitDir, "omp-session-worktree");
}

/**
 * Serialize session-worktree reuse and removal across processes: `/wt`, exit
 * cleanup, and `omp worktree clear` all take this one lock for a repository.
 * Callers pass a repository's common Git directory; realpathing it keeps linked
 * worktrees and symlinked checkouts on the same lock. The lock covers only the
 * metadata decision and its Git operation, never a post-checkout hook, a UI
 * prompt, or an ovnfs checkout's lifetime.
 */
export async function withSessionWorktreeLock<T>(commonDir: string, operation: () => Promise<T>): Promise<T> {
	return withFileLock(path.join(await fs.realpath(commonDir), "omp-session-worktrees"), operation);
}

/** An unreadable ownership marker is not permission to delete. */
async function protectedCheckout(gitDir: string): Promise<boolean> {
	try {
		return (await fs.readFile(sessionWorktreeMarker(gitDir), "utf8")).trim() === "shared";
	} catch (err) {
		return !isEnoent(err) && !isEnotdir(err);
	}
}

type WorktreeIdentity = { dev: bigint; ino: bigint; birthtimeNs: bigint };

async function assertSameWorktree(root: string, scanned: WorktreeIdentity): Promise<void> {
	const current = await fs.stat(root, { bigint: true }).catch(error => {
		if (!isEnoent(error) && !isEnotdir(error)) throw error;
		return undefined;
	});
	if (
		!current ||
		current.dev !== scanned.dev ||
		current.ino !== scanned.ino ||
		current.birthtimeNs !== scanned.birthtimeNs
	) {
		throw new Error(`Worktree ${root} changed since it was listed; refusing to remove it`);
	}
}

interface DiskEntry {
	path: string;
	identity: WorktreeIdentity;
	/** Classification of what we found on disk. */
	kind: WorktreeKind;
	/** The marker still applies when Git can no longer open this directory. */
	gitDir?: string;
	registered?: boolean;
	/** Parent repo root, when this is a registered git worktree. */
	parentRepo?: string;
	/** Branch name extracted from the parent's tracking file, when available. */
	branch?: string;
	/** When set, the entry is unhealthy and `omp worktree clear` will remove it. */
	orphanReason?: string;
}

/**
 * Run native teardown on a retained workspace before recursive removal.
 * Recursive `rm` through a live overlay mount destroys the preserved upper
 * layer entry by entry and then fails on the mountpoint itself (likewise a
 * Btrfs subvolume root, removable only via subvolume delete) — and mounts
 * survive the owning session, so the reclaim path (unlike teardown) cannot
 * rely on the creator to stop them. Side-effect-free without a retained-
 * backend sidecar (returns false); throws when the sidecar cannot be read
 * or teardown itself fails, so the caller skips removal instead of
 * traversing a possibly live mount — the entry is then reported failed
 * with the error, data intact.
 */
async function stopRetainedMount(dir: string): Promise<boolean> {
	const backend = await readRetainedMountBackend(dir);
	if (backend === undefined) return false;
	for (const name of TASK_ISOLATION_MOUNT_DIRS) {
		const candidate = path.join(dir, name);
		if (
			await fs
				.lstat(candidate)
				.then(stat => stat.isDirectory())
				.catch(() => false)
		) {
			await natives.isoStop(backend, candidate);
			return true;
		}
	}
	return false;
}

/** Discover entries in the OMP worktree directory, including legacy nested entries. */
export async function managedGitWorktrees(): Promise<ManagedWorktree[]> {
	const entries: ManagedWorktree[] = [];
	for (const entry of await scanWorktrees()) {
		const { gitDir, registered: _registered, identity: _identity, ...details } = entry;
		if (gitDir && (await protectedCheckout(gitDir))) continue;
		entries.push({ ...details, remove: () => removeEntry(entry) });
	}
	return entries;
}

async function removeEntry(entry: DiskEntry): Promise<void> {
	const { gitDir, registered, path: dir, identity } = entry;
	// Only a verified registration can supply the lock directory for `/wt`.
	if (registered && gitDir) return withSessionWorktreeLock(path.dirname(path.dirname(gitDir)), remove);
	return remove();

	async function remove(): Promise<void> {
		await assertSameWorktree(dir, identity);
		if (gitDir && (await protectedCheckout(gitDir))) {
			throw new Error(`Worktree ${dir} is shared or its marker is unreadable; refusing to remove it`);
		}
		if (!registered) return removeUnregistered(entry);
		const checkout = await registeredCheckout(dir);
		if (!checkout || checkout.info().gitDir !== gitDir) {
			throw new Error(`Worktree ${dir} is no longer registered; refusing to remove it`);
		}
		if (!(await checkout.worktreeRemove(dir, true))) throw new Error(`Git refused to remove worktree ${dir}`);
	}
}

async function removeUnregistered(entry: DiskEntry): Promise<void> {
	if (entry.kind === "task-isolation") {
		await stopRetainedMount(entry.path);
		await releaseOvnfsCheckout(entry.path);
	}
	await fs.rm(entry.path, { recursive: true, force: true });
	if (entry.parentRepo)
		await vcs
			.git(entry.parentRepo)
			?.worktreePrune()
			.catch(() => {});
}

async function scanWorktrees(): Promise<DiskEntry[]> {
	const root = getWorktreesDir();
	let topLevel: string[];
	try {
		topLevel = await fs.readdir(root);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}

	const entries: DiskEntry[] = [];
	for (const name of topLevel) {
		if (name === OVNFS_RECORD_DIR) continue;
		const dir = path.join(root, name);
		const stat = await fs.lstat(dir, { bigint: true }).catch(() => null);
		if (!stat?.isDirectory()) continue;

		const direct = await classifyDir(dir, stat);
		if (direct) {
			entries.push(direct);
			continue;
		}

		// Legacy nesting: ~/.omp/wt/<encoded-project>/<branch-or-id>
		const children = await fs.readdir(dir).catch(() => null);
		if (!children) continue;
		const before = entries.length;
		for (const child of children) {
			const childDir = path.join(dir, child);
			const childStat = await fs.lstat(childDir, { bigint: true }).catch(() => null);
			if (!childStat?.isDirectory()) continue;
			const childClassified = await classifyDir(childDir, childStat);
			if (childClassified) entries.push(childClassified);
		}
		if (entries.length === before) {
			entries.push({
				path: dir,
				identity: stat,
				kind: children.length === 0 ? "empty" : "stray",
				orphanReason: children.length === 0 ? "empty directory" : "no recognizable worktree contents",
			});
		}
	}
	return entries;
}

async function classifyDir(dir: string, identity: WorktreeIdentity): Promise<DiskEntry | null> {
	const gitEntry = path.join(dir, ".git");
	const gitStat = await fs.lstat(gitEntry).catch(() => null);
	if (gitStat?.isFile()) return classifyCheckout(dir, identity, gitEntry);
	// A task-isolation sandbox is identified by its ownership marker — written
	// before the backend materialises the mount — or by the `m`/`merged` mount
	// dir itself (legacy dirs and crashed pre-marker runs). Recognizing the
	// marker alone covers the window before mount materialisation.
	const marker = await fs.lstat(path.join(dir, ISOLATION_OWNER_FILE)).catch(() => null);
	let isIsolation = marker?.isFile() ?? false;
	if (!isIsolation) {
		for (const mountDir of TASK_ISOLATION_MOUNT_DIRS) {
			const mountStat = await fs.lstat(path.join(dir, mountDir)).catch(() => null);
			if (mountStat?.isDirectory()) {
				isIsolation = true;
				break;
			}
		}
	}
	if (!isIsolation) return null;
	const live = await hasLiveIsolationOwner(dir);
	return {
		path: dir,
		identity,
		kind: "task-isolation",
		// Only after confirming no live owner is the "no live task" claim true.
		// A running subagent's sandbox stays live so `clear` won't delete it.
		orphanReason: live ? undefined : "task-isolation leftover (no live task owns it)",
	};
}

async function classifyCheckout(dir: string, identity: WorktreeIdentity, gitEntry: string): Promise<DiskEntry> {
	const checkout = await registeredCheckout(dir);
	const entry: DiskEntry = { path: dir, identity, kind: "pr-checkout", registered: !!checkout };
	if (checkout) {
		entry.gitDir = checkout.info().gitDir;
		entry.parentRepo = checkout.primaryRoot();
		entry.branch = (await checkout.currentBranch()) ?? undefined;
		return entry;
	}
	let contents: string;
	try {
		contents = await fs.readFile(gitEntry, "utf8");
	} catch (err) {
		return { ...entry, orphanReason: `cannot read .git file: ${err instanceof Error ? err.message : String(err)}` };
	}
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
	if (!match) return { ...entry, orphanReason: "malformed .git file (no gitdir line)" };
	entry.gitDir = path.resolve(dir, match[1]);
	entry.parentRepo = path.dirname(path.dirname(path.dirname(entry.gitDir)));
	const head = await fs.readFile(path.join(entry.gitDir, "HEAD"), "utf8").catch(() => undefined);
	if (!head) entry.orphanReason = "parent repo no longer tracks this worktree";
	else entry.branch = /^ref:\s*refs\/heads\/(.+)$/.exec(head.trim())?.[1];
	return entry;
}

/** A gitfile alone could be a separate Git directory, a submodule or a stale copy of another checkout. */
async function registeredCheckout(dir: string): Promise<VcsGitRepo | undefined> {
	const checkout = vcs.git(dir);
	if (!checkout) return undefined;
	const { repoRoot, gitDir, commonDir } = checkout.info();
	if (
		resolveEquivalentPath(repoRoot) !== resolveEquivalentPath(dir) ||
		resolveEquivalentPath(path.dirname(gitDir)) !== resolveEquivalentPath(path.join(commonDir, "worktrees"))
	) {
		return undefined;
	}
	const backPointer = await fs.readFile(path.join(gitDir, "gitdir"), "utf8").catch(() => undefined);
	if (
		!backPointer ||
		resolveEquivalentPath(path.resolve(gitDir, backPointer.trimEnd())) !==
			resolveEquivalentPath(path.join(dir, ".git"))
	) {
		return undefined;
	}
	return checkout;
}
