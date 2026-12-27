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

/** Marker contents, or undefined when the checkout has no marker. */
async function readSessionWorktreeMarker(gitDir: string): Promise<string | undefined> {
	try {
		return (await fs.readFile(sessionWorktreeMarker(gitDir), "utf8")).trim();
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return undefined;
		throw err;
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
	/** Admin directory from a linked checkout's .git file, even if its repo is gone. */
	gitDir?: string;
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
				.stat(candidate)
				.then(stat => stat.isDirectory())
				.catch(() => false)
		) {
			await natives.isoStop(backend, candidate);
			return true;
		}
	}
	return false;
}

/**
 * Discover entries in the OMP worktree directory, including legacy nested
 * entries, plus the current repository's session worktrees registered beside
 * their source checkout. Shared trees are never managed, even in the OMP
 * base. Outside the base, only trees marked `owned` are managed.
 */
export async function managedGitWorktrees(cwd?: string, warn?: (message: string) => void): Promise<ManagedWorktree[]> {
	const repo = cwd === undefined ? null : vcs.git(cwd);
	const primaryRoot = repo?.primaryRoot();
	const linked = repo ? (await repo.worktrees()).slice(1) : [];
	const incomplete = new Set<string>();
	for (const wt of linked) {
		if (wt.detached || wt.branch || wt.head) continue;
		incomplete.add(resolveEquivalentPath(wt.path));
		const repair = primaryRoot
			? ` Inspect with 'git -C ${JSON.stringify(primaryRoot)} worktree list'; recover any changes you need first, then clear stale metadata with 'git -C ${JSON.stringify(primaryRoot)} worktree prune'.`
			: " Inspect the registration and clear it manually once you are sure it holds no changes you need.";
		warn?.(
			`Incomplete Git worktree registration for ${JSON.stringify(wt.path)}: cannot read HEAD; left in place, not removed (ownership cannot be verified).${repair}`,
		);
	}
	const entries: ManagedWorktree[] = [];
	for (const entry of await scanWorktrees()) {
		if (incomplete.size > 0 && incomplete.has(resolveEquivalentPath(entry.path))) continue;
		const { gitDir, identity: _identity, ...details } = entry;
		if (gitDir) {
			// Unlike adjacent worktrees, ordinary checkouts in the base need no marker.
			const removable = await readSessionWorktreeMarker(gitDir).then(
				marker => marker !== "shared",
				() => false,
			);
			if (!removable) continue;
		}
		entries.push({ ...details, remove: () => removeEntry(entry) });
	}
	if (!repo) return entries;
	const known = new Set(entries.map(entry => resolveEquivalentPath(entry.path)));
	const primary = repo.primaryRoot();
	const commonDir = resolveEquivalentPath(repo.info().commonDir);
	const adminRoot = path.join(commonDir, "worktrees");
	for (const wt of linked) {
		const root = resolveEquivalentPath(wt.path);
		if (known.has(root) || incomplete.has(root)) continue;
		const belongsToRepo = (checkout: VcsGitRepo) => {
			const info = checkout.info();
			return (
				resolveEquivalentPath(info.repoRoot) === root &&
				resolveEquivalentPath(info.commonDir) === commonDir &&
				path.relative(adminRoot, path.dirname(resolveEquivalentPath(info.gitDir))) === ""
			);
		};
		const identity = await fs.stat(root, { bigint: true }).catch(() => null);
		if (!identity?.isDirectory()) continue;
		const checkout = vcs.git(root);
		if (!checkout || !belongsToRepo(checkout)) continue;
		const gitDir = checkout.info().gitDir;
		// Only an unequivocal ownership marker makes this an OMP session worktree.
		if ((await readSessionWorktreeMarker(gitDir).catch(() => undefined)) !== "owned") continue;
		const branch = wt.branch?.replace(/^refs\/heads\//, "");
		known.add(root);
		entries.push({
			path: root,
			kind: "pr-checkout",
			parentRepo: primary,
			branch,
			remove: async () => {
				await withSessionWorktreeLock(commonDir, async () => {
					await assertSameWorktree(root, identity);
					const current = vcs.git(root);
					if (
						!current ||
						!belongsToRepo(current) ||
						current.info().gitDir !== gitDir ||
						(await readSessionWorktreeMarker(gitDir)) !== "owned"
					) {
						throw new Error(`Worktree ${root} is no longer owned by this tool; refusing to remove it`);
					}
					if (!(await repo.worktreeRemove(root, true))) {
						throw new Error(`Git refused to remove worktree ${root}`);
					}
				});
			},
		});
	}
	return entries;
}

async function removeEntry(entry: DiskEntry): Promise<void> {
	const parent = entry.parentRepo ? vcs.git(entry.parentRepo) : null;
	const info = entry.gitDir ? vcs.gitInfo(entry.path) : null;
	const checkout = info && resolveEquivalentPath(info.repoRoot) === resolveEquivalentPath(entry.path) ? info : null;
	const gitDir = checkout?.gitDir ?? entry.gitDir;
	const remove = async () => {
		await assertSameWorktree(entry.path, entry.identity);
		// Reuse can mark a checkout shared after the scan; check under the same lock as `/wt`.
		if (gitDir && (await readSessionWorktreeMarker(gitDir)) === "shared") {
			throw new Error(`Worktree ${entry.path} is shared; refusing to remove it`);
		}
		if (entry.kind === "pr-checkout" && !entry.orphanReason && (await parent?.worktreeRemove(entry.path, true)))
			return;
		if (entry.kind === "task-isolation") {
			await stopRetainedMount(entry.path);
			await releaseOvnfsCheckout(entry.path);
		}
		await fs.rm(entry.path, { recursive: true, force: true });
		await parent?.worktreePrune().catch(() => {});
	};
	const commonDir = checkout?.commonDir ?? parent?.info().commonDir;
	if (commonDir) return withSessionWorktreeLock(commonDir, remove);
	await remove();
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
		const stat = await fs.stat(dir, { bigint: true }).catch(() => null);
		if (!stat?.isDirectory()) continue;

		const direct = await classifyDir(dir, stat);
		if (direct) {
			entries.push(direct);
			continue;
		}

		// Legacy nesting: ~/.omp/wt/<encoded-project>/<branch-or-id>
		let children: string[];
		try {
			children = await fs.readdir(dir);
		} catch {
			continue;
		}
		let nested = 0;
		for (const child of children) {
			const childDir = path.join(dir, child);
			const childStat = await fs.stat(childDir, { bigint: true }).catch(() => null);
			if (!childStat?.isDirectory()) continue;
			const childClassified = await classifyDir(childDir, childStat);
			if (childClassified) {
				entries.push(childClassified);
				nested += 1;
			}
		}
		if (nested === 0) {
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
	const gitStat = await fs.stat(gitEntry).catch(() => null);
	if (gitStat?.isFile()) {
		return { ...(await classifyPrCheckout(dir, gitEntry)), identity };
	}
	// A task-isolation sandbox is identified by its ownership marker — written
	// before the backend materialises the mount — or by the `m`/`merged` mount
	// dir itself (legacy dirs and crashed pre-marker runs). Recognizing the
	// marker alone keeps an in-progress sandbox from being mistaken for a stray
	// during the window between marker creation and mount materialisation.
	let isIsolation = await Bun.file(path.join(dir, ISOLATION_OWNER_FILE)).exists();
	if (!isIsolation) {
		for (const mountDir of TASK_ISOLATION_MOUNT_DIRS) {
			const mountStat = await fs.stat(path.join(dir, mountDir)).catch(() => null);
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

async function classifyPrCheckout(dir: string, gitEntry: string): Promise<Omit<DiskEntry, "identity">> {
	let contents: string;
	try {
		contents = await fs.readFile(gitEntry, "utf8");
	} catch (err) {
		return {
			path: dir,
			kind: "pr-checkout",
			orphanReason: `cannot read .git file: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
	// Git reads a relative gitdir (written under `worktree.useRelativePaths`) from the checkout, not the cwd.
	if (!match?.[1]) {
		return { path: dir, kind: "pr-checkout", orphanReason: "malformed .git file (no gitdir line)" };
	}
	const gitDir = path.resolve(dir, match[1]);
	// The admin dir is usually `<parent-repo>/.git/worktrees/<name>`; back out the repo root.
	const parentRepo = path.dirname(path.dirname(path.dirname(gitDir)));
	const branch = await readWorktreeBranch(path.join(gitDir, "HEAD"));

	const parentDirStat = await fs.stat(gitDir).catch(() => null);
	if (!parentDirStat?.isDirectory()) {
		return {
			path: dir,
			kind: "pr-checkout",
			gitDir,
			parentRepo,
			branch,
			orphanReason: "parent repo no longer tracks this worktree",
		};
	}
	const parentRepoStat = await fs.stat(parentRepo).catch(() => null);
	if (!parentRepoStat?.isDirectory()) {
		return {
			path: dir,
			kind: "pr-checkout",
			gitDir,
			parentRepo,
			branch,
			orphanReason: "parent repo missing",
		};
	}
	return { path: dir, kind: "pr-checkout", gitDir, parentRepo, branch };
}

async function readWorktreeBranch(headFile: string): Promise<string | undefined> {
	try {
		const head = (await fs.readFile(headFile, "utf8")).trim();
		const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
		return refMatch?.[1];
	} catch {
		return undefined;
	}
}
