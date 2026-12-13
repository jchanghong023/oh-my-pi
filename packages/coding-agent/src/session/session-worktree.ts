/** Session relocation and exit policy for worktrees `/wt` creates or reuses. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { sanitizeDisplayLines, sanitizeDisplayWarnings, shortenPath } from "../utils/render-utils";
import { $which, hashPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { SettingValueOf } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgWorktreeBase, type cfgWorktreeOnExit } from "../task/settings";
import { formatIsolationBackend } from "../task/worktree";
import type { SessionWorktree, WorktreeBackend } from "../worktree/backend";
import { gitWorktree } from "../worktree/git";
import { sessionWorktreeMarker, withSessionWorktreeLock } from "../worktree/git-managed";
import { resolveAvailableWorktreePath } from "../worktree/paths";
import { creationBackend, worktreeBackend, worktreeOrigin } from "../worktree/worktrees";
import type { AgentSession } from "./agent-session";

const pendingHook = Symbol("pending worktree hook");

interface PendingWorktreeHook {
	gitDir: string;
	worktree: SessionWorktreeResult;
}

/** Hooks are due only for the exact registered checkout the session created. */
const pendingWorktreeHooks = new Map<string, PendingWorktreeHook>();

/** A session worktree plus whether `/wt` created its checkout and its branch. */
export type SessionWorktreeResult = SessionWorktree & {
	/**
	 * `false` when `/wt` reused a worktree that already held the branch. Absent
	 * only from callers that predate reuse; such a checkout counts as created.
	 */
	created?: boolean;
	/**
	 * `false` when the branch already existed, so exit keeps it even after a
	 * clean worktree is removed. Absent only from callers that predate reuse;
	 * such a branch counts as created by `/wt`.
	 */
	createdBranch?: boolean;
	/**
	 * The session that created this checkout, as recorded in its ownership
	 * sidecar. Removal refuses a checkout another session created at this path
	 * after ours was deleted.
	 */
	session?: string;
	/**
	 * Set when the checkout was created but its ownership marker or owner
	 * sidecar could not be written. The worktree is kept on exit instead of
	 * removed; callers show this warning when the creation succeeds.
	 */
	ownershipWarning?: string;
	[pendingHook]?: PendingWorktreeHook;
};

/** State of a session-owned worktree at exit. */
export interface SessionWorktreeState {
	/** Worktree has uncommitted or untracked changes. */
	dirty: boolean;
	/** Branch tip moved off `baseCommit`; the branch is kept on removal. */
	moved: boolean;
	/** Worktree `HEAD` is not the branch tip, so its commits may be on no branch. */
	offBranch: boolean;
}

/** `worktree.onExit` policy for worktrees this launch created. */
export type WorktreeExitPolicy = SettingValueOf<typeof cfgWorktreeOnExit>;

/** What to do with a session-owned worktree when the session exits. */
export type WorktreeExitAction = "keep" | "remove" | "prompt";

/**
 * Map the `worktree.onExit` policy and the worktree's state to an exit action.
 * `remove` only removes worktrees with nothing to lose; `force` removes every
 * worktree; anything else prompts.
 */
export function decideWorktreeExit(policy: WorktreeExitPolicy, state: SessionWorktreeState): WorktreeExitAction {
	if (policy === "keep") return "keep";
	if (policy === "force") return "remove";
	if (policy === "remove" && !state.dirty && !state.moved && !state.offBranch) return "remove";
	return "prompt";
}

/** Reports whether `cwd` is a primary Git checkout with commits, not an existing worktree. */
export async function canAutoCreateWorktree(cwd: string, settings?: Settings): Promise<boolean> {
	const repository = vcs.git(cwd);
	if (!repository || (await worktreeOrigin(cwd, settings))) return false;
	return Boolean(await repository.headSha());
}

/** Default `/wt` branch name: `wt/<yyyymmdd-hhmmss>`. */
export function defaultSessionWorktreeBranch(now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `wt/${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** One-line confirmation shown after the session moved into `worktree`, or found it on `branch`. */
export function formatSessionWorktreeSummary(worktree: SessionWorktreeResult): string {
	const on = `${worktree.path} on branch ${worktree.branch}`;
	if (worktree.ovnfs) {
		const { checkout } = worktree.ovnfs;
		return `Moved to ovnfs checkout ${checkout} at ${on} (started from clean HEAD; \`ovnfs land ${checkout}\` lands its commits).`;
	}
	if (worktree.created === false) {
		return `Reused worktree ${on}; its checked-out state was left untouched.`;
	}
	const how =
		worktree.clonedWith === undefined ? "checked out" : `cloned via ${formatIsolationBackend(worktree.clonedWith)}`;
	// An existing branch without a worktree starts at its tip, not at the source HEAD.
	const from = worktree.createdBranch === false ? "started from the branch tip" : "started from clean HEAD";
	return `Moved to worktree ${on} (${how}, ${from}).`;
}

/** Use the original creation on first entry, including the base SHA and source for exit cleanup. */
export function sessionWorktreeForEntry(worktree: SessionWorktreeResult): SessionWorktreeResult {
	const pending = worktree[pendingHook];
	return worktree.created === false && pending && pendingWorktreeHooks.get(pending.gitDir) === pending
		? { ...pending.worktree, [pendingHook]: pending }
		: worktree;
}

/** Bytes at the end of a failed hook's output that are searched for its last line. */
const HOOK_OUTPUT_TAIL_BYTES = 4096;

/**
 * Runs the `post-checkout` hook of a worktree `/wt` created, a linked git worktree or an ovnfs
 * checkout, with the arguments `git worktree add` gives it, then has `session` rediscover skills and
 * slash commands so it sees what the hook added. An ovnfs checkout has its own git dir without
 * `hooks/`, so there only a hook found through `core.hooksPath` runs. Never throws: a failing hook
 * keeps the worktree and comes back as a display-ready warning.
 */
export async function runSessionWorktreeHook(
	worktree: SessionWorktreeResult,
	session: Pick<AgentSession, "isDisposed" | "refreshSkillsAndCommands">,
): Promise<string[]> {
	const pending = worktree[pendingHook];
	if (pending) {
		// Claim only when we actually reach the hook; relocation or notification may fail first.
		if (pendingWorktreeHooks.get(pending.gitDir) !== pending) return [];
		pendingWorktreeHooks.delete(pending.gitDir);
		worktree = pending.worktree;
	} else if (worktree.created === false) {
		return [];
	}
	// Without a `git` executable no hook can run: stay silent, as `/wt` was before it ran hooks.
	if (!$which("git")) return [];
	const warnings: string[] = [];
	try {
		const hook = await vcs.runPostCheckoutHook(worktree.path, worktree.baseCommit);
		if (hook.exitCode !== 0) {
			// `git hook run` sends the hook's stdout to stderr; the fallback for git older than 2.36 keeps
			// them apart, and stderr's last line wins.
			const tails = [hook.stdout, hook.stderr].map(bytes =>
				new TextDecoder().decode(bytes.subarray(-HOOK_OUTPUT_TAIL_BYTES)),
			);
			const lastLine = sanitizeDisplayLines(tails.join("\n"))
				.map(line => line.trim())
				.findLast(Boolean);
			warnings.push(`post-checkout hook exited with ${hook.exitCode}${lastLine ? `: ${lastLine}` : ""}`);
		}
	} catch (error) {
		warnings.push(`post-checkout hook could not run: ${error instanceof Error ? error.message : String(error)}`);
	}
	// The session can end while the hook runs.
	if (!session.isDisposed) {
		try {
			await session.refreshSkillsAndCommands();
		} catch (error) {
			warnings.push(`skill and command rescan failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return sanitizeDisplayWarnings(warnings.map(warning => `Worktree created, but ${warning}`));
}

/** `value` as an absolute directory with `~` expanded, or undefined when unset or relative. */
function explicitDirectory(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const expanded =
		trimmed === "~"
			? os.homedir()
			: trimmed.startsWith("~/") || trimmed.startsWith("~\\")
				? path.join(os.homedir(), trimmed.slice(2))
				: trimmed;
	return path.isAbsolute(expanded) ? path.normalize(expanded) : undefined;
}

/**
 * The managed base only when the user set `OMP_WORKTREE_DIR` or `worktree.base`;
 * unset leaves `/wt` worktrees beside their source checkout.
 */
function configuredWorktreeBase(settings: Settings): string | undefined {
	return explicitDirectory(process.env.OMP_WORKTREE_DIR) ?? explicitDirectory(cfgWorktreeBase.get(settings));
}

/** Ownership marker contents, or undefined when this checkout predates markers. */
async function readSessionWorktreeMarker(gitDir: string): Promise<string | undefined> {
	return fs.readFile(sessionWorktreeMarker(gitDir), "utf8").catch(error => {
		if (!isEnoent(error)) throw error;
		return undefined;
	});
}

/** Sidecar beside the ownership marker naming the session that created the worktree. */
function sessionWorktreeOwnerFile(gitDir: string): string {
	return `${sessionWorktreeMarker(gitDir)}.session`;
}

/** Records `session` as the worktree's creator, so its later `/wt` runs keep it owned. */
async function recordSessionWorktreeOwner(gitDir: string, session: string | undefined): Promise<void> {
	if (!session) return;
	await fs.writeFile(sessionWorktreeOwnerFile(gitDir), session);
}

/** Session recorded as the worktree's creator, or undefined when none was recorded. */
async function readSessionWorktreeOwner(gitDir: string): Promise<string | undefined> {
	return fs.readFile(sessionWorktreeOwnerFile(gitDir), "utf8").catch(error => {
		if (!isEnoent(error)) throw error;
		return undefined;
	});
}

/** Use the current registration's creator, not the path a session remembers creating. */
async function reuseSessionWorktree(
	worktree: SessionWorktreeResult,
	gitDir: string | undefined,
	session: string | undefined,
): Promise<SessionWorktreeResult> {
	if (!gitDir) return worktree;
	if (!session || (await readSessionWorktreeOwner(gitDir))?.trim() !== session) {
		await markSessionWorktreeShared(gitDir);
	} else {
		const pending = pendingWorktreeHooks.get(gitDir);
		if (pending?.worktree.session === session && pending.worktree.branch === worktree.branch) {
			worktree[pendingHook] = pending;
		}
	}
	return worktree;
}

/**
 * Why `wt` must not be removed, or undefined when this session still solely
 * owns it. A Git checkout is ours only when its marker says `owned` and its
 * owner sidecar still names the session that created it: another session
 * reusing the checkout rewrites the marker to `shared`, and one rebuilding the
 * checkout at this path after ours was deleted records itself as owner. A
 * missing marker, owner, or checkout proves nothing. An ovnfs checkout is
 * recorded per session and never reused.
 */
async function worktreeRemovalRefusal(wt: SessionWorktreeResult): Promise<string | undefined> {
	if (wt.ovnfs) return undefined;
	const gitEntry = await fs.stat(path.join(wt.path, ".git")).catch(() => undefined);
	const checkout = gitEntry ? vcs.git(wt.path) : null;
	if (!checkout) return "its checkout is already gone";
	const { gitDir } = checkout.info();
	const marker = await readSessionWorktreeMarker(gitDir);
	if (marker === "shared") return "another session reused it";
	if (marker !== "owned") return "its ownership marker is missing";
	if (wt.session) {
		const owner = (await readSessionWorktreeOwner(gitDir))?.trim();
		if (owner !== wt.session) return owner ? "another session created it" : "its session owner is unrecorded";
	}
	return undefined;
}

/** The checkout already on `branch` in this repository, if it is usable. */
async function findBranchCheckout(
	repository: VcsGitRepo,
	cwd: string,
	branch: string,
	branchRef: string,
	baseCommit: string,
	session: string | undefined,
): Promise<SessionWorktreeResult | undefined> {
	if ((await repository.currentBranch()) === branch) {
		// The session already lives on the branch, possibly in a subdirectory: keep
		// its exact cwd so `/wt` does not relocate it to the repository root.
		return reuseSessionWorktree(
			{ path: cwd, branch, sourceCwd: cwd, baseCommit, keptChanges: false, created: false, createdBranch: false },
			repository.linkedWorktree() ? repository.info().gitDir : undefined,
			session,
		);
	}
	const { repoRoot, commonDir } = repository.info();
	const worktrees = await repository.worktrees();
	let invalidRegistration: Error | undefined;
	for (const existing of worktrees) {
		if (existing.branch !== branchRef) continue;
		const primary = existing === worktrees[0];
		let registeredPath = existing.path;
		// A separate Git directory has no implicit path back to the primary
		// checkout. Listings may report the caller's root or the metadata dir.
		if (
			primary &&
			repository.linkedWorktree() &&
			(path.relative(repoRoot, registeredPath) === "" || path.relative(commonDir, registeredPath) === "")
		) {
			const configuredRoot = await repository.configGet("core.worktree");
			if (!configuredRoot) {
				invalidRegistration ??= new Error(
					`Cannot locate the primary checkout of '${branch}' from '${cwd}': its Git directory is separate and has no core.worktree path. Open OMP from the primary checkout instead.`,
				);
				continue;
			}
			registeredPath = path.resolve(commonDir, configuredRoot);
		}
		try {
			const reusedPath = await fs.realpath(registeredPath);
			const checkout = vcs.requireGit(reusedPath);
			const info = checkout.info();
			const canonicalCommonDir = await fs.realpath(commonDir);
			if (
				(await fs.realpath(info.repoRoot)) !== reusedPath ||
				(await fs.realpath(info.commonDir)) !== canonicalCommonDir ||
				(primary && (await fs.realpath(info.gitDir)) !== canonicalCommonDir) ||
				(await checkout.head()).refName !== branchRef
			) {
				throw new Error("Directory is not a checkout of the requested branch in this repository.");
			}
			return await reuseSessionWorktree(
				{
					path: reusedPath,
					branch,
					sourceCwd: cwd,
					baseCommit,
					keptChanges: false,
					created: false,
					createdBranch: false,
				},
				primary ? undefined : info.gitDir,
				session,
			);
		} catch (cause) {
			invalidRegistration ??= new Error(
				`Cannot reuse worktree ${registeredPath} for '${branch}'. Restore the checkout or run \`git worktree repair\` if it was moved; its registration was left intact.`,
				{ cause },
			);
		}
	}
	if (invalidRegistration) throw invalidRegistration;
	return undefined;
}

async function markSessionWorktreeShared(gitDir: string): Promise<void> {
	if ((await readSessionWorktreeMarker(gitDir)) === "owned") {
		await fs.writeFile(sessionWorktreeMarker(gitDir), "shared");
	}
}

/** Create a linked Git worktree, always from committed state. */
async function createLinkedSessionWorktree(
	repository: VcsGitRepo,
	settings: Settings,
	cwd: string,
	branch: string,
	branchRef: string,
	createdBranch: boolean,
	baseCommit: string,
	session: string | undefined,
): Promise<SessionWorktreeResult> {
	const sourceRoot = repository.info().repoRoot;
	const primaryRoot = repository.primaryRoot();
	const slug = branch.replaceAll(/[^A-Za-z0-9._-]+/g, "-");
	const name = `${slug}-${hashPath(primaryRoot)}`;
	// An explicit managed base keeps the tree visible to `omp worktree`; otherwise
	// put it beside the source checkout. A subdirectory's parent would land inside
	// the source tree.
	const managedBase = configuredWorktreeBase(settings);
	const basePath = managedBase ? path.join(managedBase, name) : path.join(path.dirname(sourceRoot), name);
	const worktreePath = await resolveAvailableWorktreePath(basePath, await repository.worktrees());
	await fs.mkdir(path.dirname(worktreePath), { recursive: true });
	if (createdBranch) await repository.createBranch(branch, baseCommit, false);
	// `clone: false` checks out only the commit: a live-tree clone could carry
	// staged or untracked files from the source into the new worktree.
	const result = await repository.worktreeAdd(worktreePath, branchRef, {
		detach: false,
		clone: false,
		keepChanges: false,
	});
	const canonicalPath = await fs.realpath(worktreePath);
	const { gitDir } = vcs.requireGit(canonicalPath).info();
	// The checkout and branch already exist: a failed marker or owner write only
	// leaves them unowned, so report the creation and let exit cleanup keep it
	// with a warning instead of claiming the creation failed.
	let ownershipWarning: string | undefined;
	const noteOwnershipFailure = (error: unknown) => {
		const detail = error instanceof Error ? error.message : String(error);
		ownershipWarning ??= sanitizeDisplayWarnings([
			`Worktree created; ownership unconfirmed, so it will not be removed automatically on exit.${detail ? ` (${detail})` : ""}`,
		])[0];
	};
	await fs.writeFile(sessionWorktreeMarker(gitDir), "owned").catch(error => {
		logger.warn("worktree created without an ownership marker", { path: canonicalPath, error });
		noteOwnershipFailure(error);
	});
	await recordSessionWorktreeOwner(gitDir, session).catch(error => {
		logger.warn("worktree created without an owner record", { path: canonicalPath, error });
		noteOwnershipFailure(error);
	});
	const worktree: SessionWorktreeResult = {
		path: canonicalPath,
		branch,
		clonedWith: result.clonedWith ?? undefined,
		cloneError: result.cloneError ?? undefined,
		sourceCwd: cwd,
		baseCommit,
		keptChanges: false,
		created: true,
		createdBranch,
		session,
		ownershipWarning,
	};
	if (session) {
		const pending = { gitDir, worktree };
		pendingWorktreeHooks.set(gitDir, pending);
		return { ...worktree, [pendingHook]: pending };
	}
	return worktree;
}

/** A new branch's ovnfs checkout, created after the session-worktree lock is released. */
interface PendingOvnfsWorktree {
	kind: "ovnfs";
	backend: WorktreeBackend;
	baseCommit: string;
}

/**
 * Resolve the worktree for `/wt`. Reuses the checkout already on `branch`,
 * including this session's own, so no worktree can hold a branch twice.
 * Otherwise creates a linked Git worktree beside the source checkout (or in an
 * explicitly configured `worktree.base`): from the branch tip for an existing
 * branch, or from the source `HEAD` for a new one. A new branch still becomes
 * an ovnfs checkout when `isolation.backend` selects it. Uncommitted changes
 * never leave either checkout.
 * Throws with a user-facing message when `cwd` is not a git checkout, the
 * branch name is invalid, an existing registration is broken, or git or ovnfs
 * refuses. An ovnfs checkout records `options.session`, the session moving in.
 * Branch resolution, reuse, Git creation, and the ownership marker are
 * serialized across processes with the repository's session-worktree lock; the
 * lock is released before an ovnfs checkout is copied and before the caller
 * runs the post-checkout hook or moves the session.
 */
export async function createSessionWorktree(
	cwd: string,
	settings: Settings,
	branch: string,
	options: { session?: string } = {},
): Promise<SessionWorktreeResult> {
	try {
		await settings.flush();
	} catch (err) {
		throw new Error(`Failed to save pending settings: ${err instanceof Error ? err.message : String(err)}`);
	}
	const repository = vcs.git(cwd);
	if (!repository) {
		throw new Error(`Not inside a git repository: ${cwd}`);
	}
	if (!/^[^\s~^:?*[\\]+$/.test(branch) || branch.startsWith("-") || branch.endsWith("/") || branch.includes("..")) {
		throw new Error(`Invalid branch name: ${branch}`);
	}
	const resolution = await withSessionWorktreeLock(
		repository.info().commonDir,
		async (): Promise<SessionWorktreeResult | PendingOvnfsWorktree> => {
			const branchRef = `refs/heads/${branch}`;
			const branchCommit = await repository.resolveRef(branchRef);
			const createdBranch = branchCommit === null || branchCommit === undefined;
			const baseCommit = branchCommit ?? (await repository.headSha());
			if (!baseCommit) {
				throw new Error(`Cannot create a worktree: ${cwd} has no commits.`);
			}
			if (!createdBranch) {
				const reused = await findBranchCheckout(repository, cwd, branch, branchRef, baseCommit, options.session);
				if (reused) return reused;
			}
			// Use the same selection as every other creation path: the shared Git backend
			// or an ovnfs checkout. Only Git needs `/wt`'s reuse, placement, and marker.
			if (createdBranch) {
				const backend = creationBackend(settings);
				// Copying an ovnfs checkout is slow and changes nothing in this repository,
				// so do it after releasing the lock other sessions contend for.
				if (backend !== gitWorktree) return { kind: "ovnfs", backend, baseCommit };
			}
			return createLinkedSessionWorktree(
				repository,
				settings,
				cwd,
				branch,
				branchRef,
				createdBranch,
				baseCommit,
				options.session,
			);
		},
	);
	if (!("kind" in resolution)) return resolution;
	const worktree = await resolution.backend.create({
		repository,
		settings,
		branch,
		sourceCwd: cwd,
		baseCommit: resolution.baseCommit,
		keptChanges: false,
		session: options.session,
	});
	return { ...worktree, created: true, createdBranch: true, session: options.session };
}

/** State of `wt` plus a fingerprint that changes whenever any file, ref, or `HEAD` in it changes. */
interface WorktreeSnapshot {
	state: SessionWorktreeState;
	fingerprint: string;
	/** Worktree directory still exists as a git checkout. */
	present: boolean;
}

async function snapshotSessionWorktree(wt: SessionWorktree): Promise<WorktreeSnapshot> {
	const { checkout: worktreeRepo, branchRepo, missingBranchRepoMeansMoved } = await worktreeBackend(wt).inspect(wt);
	let moved = missingBranchRepoMeansMoved;
	let tip: string | null | undefined;
	if (branchRepo) {
		tip = await branchRepo.resolveRef(`refs/heads/${wt.branch}`);
		moved = tip !== null && tip !== undefined && tip !== wt.baseCommit;
	}
	if (!worktreeRepo) {
		return { state: { dirty: false, moved, offBranch: false }, fingerprint: `missing\0${tip ?? ""}`, present: false };
	}
	const status = await worktreeRepo.statusPorcelain({ untracked: "all", nulTerminated: true });
	const head = await worktreeRepo.headSha();
	// Porcelain codes do not change when an already-modified file is edited again,
	// so fold in each changed path's size and mtime.
	const parts = [head ?? "", tip ?? "", status];
	const entries = status.split("\0");
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.length < 4) continue;
		// Renames and copies are followed by their source path as a separate entry.
		if (entry[0] === "R" || entry[0] === "C") i++;
		const file = entry.slice(3);
		const stat = await fs.stat(path.join(wt.path, file)).catch(() => undefined);
		parts.push(stat ? `${file}:${stat.size}:${stat.mtimeMs}` : `${file}:-`);
	}
	return {
		state: { dirty: status.length > 0, moved, offBranch: Boolean(head) && head !== tip },
		fingerprint: Bun.hash(parts.join("\0")).toString(16),
		present: true,
	};
}

/**
 * Gets the state of `wt`. A missing worktree is not dirty and not off-branch; a
 * deleted branch has not moved; a missing source repo counts as moved so the
 * branch is never deleted; a missing ovnfs checkout took its branch along, so
 * it has not moved. Throws when the daemon serving an ovnfs checkout cannot start.
 */
export async function inspectSessionWorktree(wt: SessionWorktree): Promise<SessionWorktreeState> {
	return (await snapshotSessionWorktree(wt)).state;
}

/** Describes what removing a worktree in `state` would lose, for the exit prompt. */
function describeWorktreeRisk(wt: SessionWorktree, state: SessionWorktreeState): string {
	const issues: string[] = [];
	if (state.dirty) issues.push("has uncommitted changes");
	if (state.moved) issues.push("has new commits (branch is kept)");
	if (state.offBranch) issues.push(`HEAD is not on ${wt.branch}; commits only reachable from HEAD are lost`);
	return issues.join("; ");
}

/** A worktree chosen for removal at exit. */
export interface WorktreeExitPlan {
	worktree: SessionWorktreeResult;
	/**
	 * Snapshot fingerprint at the time removal was decided or approved; the
	 * worktree is kept if it changed since. Absent under `force`: removed regardless.
	 */
	approvedFingerprint?: string;
}

/**
 * Applies `policy` to `owned` and returns the worktrees to remove, newest first.
 * Calls `confirm` for each worktree that needs a prompt; inspection errors go to
 * `warn` and keep that worktree. A worktree `/wt` reused belongs to whoever
 * created it and is never removed here; one another session reused (marker
 * `shared`) or whose ownership cannot be proven is kept with a warning.
 */
export async function planWorktreeExit(
	owned: readonly SessionWorktreeResult[],
	policy: WorktreeExitPolicy,
	confirm: (title: string, message: string) => Promise<boolean>,
	warn: (message: string) => void,
): Promise<WorktreeExitPlan[]> {
	if (policy === "keep") return [];
	const plan: WorktreeExitPlan[] = [];
	// Newest first: a `/wt` worktree may have been forked from an older owned one.
	for (const worktree of owned.toReversed()) {
		if (worktree.created === false) continue;
		try {
			const refusal = await worktreeRemovalRefusal(worktree);
			if (refusal) {
				warn(`Kept worktree ${shortenPath(worktree.path)}: ${refusal}.`);
				continue;
			}
			const { state, fingerprint } = await snapshotSessionWorktree(worktree);
			const action = decideWorktreeExit(policy, state);
			if (action === "keep") continue;
			if (action === "remove") {
				plan.push(policy === "force" ? { worktree } : { worktree, approvedFingerprint: fingerprint });
				continue;
			}
			const risk = describeWorktreeRisk(worktree, state);
			const message = `${shortenPath(worktree.path)} (${worktree.branch})${risk ? `: ${risk}` : ""}`;
			if (await confirm("Remove worktree?", message)) plan.push({ worktree, approvedFingerprint: fingerprint });
		} catch (err) {
			warn(err instanceof Error ? err.message : String(err));
		}
	}
	return plan;
}

/**
 * Removes the planned worktrees in order, keeping any with an `approvedFingerprint`
 * that changed at all since removal was decided or approved. Returns one message
 * per kept or failed worktree, plus a resume note when the worktree holding the
 * process cwd is removed.
 */
export async function removeExitWorktrees(plan: readonly WorktreeExitPlan[]): Promise<string[]> {
	const messages: string[] = [];
	for (const { worktree, approvedFingerprint } of plan) {
		try {
			const { state, fingerprint, present } = await snapshotSessionWorktree(worktree);
			// A vanished worktree holds nothing to lose; `state.moved` still guards the branch.
			if (present && approvedFingerprint !== undefined && fingerprint !== approvedFingerprint) {
				messages.push(`Kept worktree ${shortenPath(worktree.path)}: it changed while the session was closing.`);
				continue;
			}
			// Git cannot open the source repo while our cwd is the deleted worktree.
			const rel = path.relative(worktree.path, process.cwd());
			const holdsCwd = !rel.startsWith("..") && !path.isAbsolute(rel);
			if (holdsCwd) process.chdir(worktree.sourceCwd);
			await removeSessionWorktree(worktree, state.moved);
			if (holdsCwd) {
				const commits = state.moved ? `; its commits are on branch ${worktree.branch}` : "";
				messages.push(
					`Removed worktree ${shortenPath(worktree.path)}. Resuming opens in the directory you launch omp from${commits}.`,
				);
			}
		} catch (err) {
			messages.push(err instanceof Error ? err.message : String(err));
		}
	}
	return messages;
}

/**
 * Remove `wt` unless another session reused it, its ownership marker is
 * missing, or its checkout is gone; then keep it and throw a user-facing
 * message. A branch that predated `/wt` is always kept, as is every branch
 * whose tip `moved`. A Git checkout's final marker check and removal run under
 * the repository's session-worktree lock, so a concurrent `/wt` reuse either
 * lands before this check or after the removal. An ovnfs checkout's moved
 * branch is first copied into the source repo, where it is kept; its daemon
 * operations stay outside that lock. Throws when git or ovnfs refuses a step;
 * the checkout then stays.
 */
export async function removeSessionWorktree(wt: SessionWorktreeResult, moved: boolean): Promise<void> {
	if (wt.created === false) return;
	const remove = async () => {
		const refusal = await worktreeRemovalRefusal(wt);
		if (refusal) {
			throw new Error(`Kept worktree ${shortenPath(wt.path)}: ${refusal}; branch '${wt.branch}' was kept.`);
		}
		// Only a branch this session created may disappear with a clean worktree.
		await worktreeBackend(wt).remove(wt, moved || (wt.createdBranch === false && !wt.ovnfs));
	};
	// An ovnfs checkout is recorded per session and never shares this repository
	// lock; its daemon round trips must not hold up `/wt` or exit cleanup.
	const commonDir = wt.ovnfs ? undefined : vcs.git(wt.sourceCwd)?.info().commonDir;
	if (!commonDir) return remove();
	await withSessionWorktreeLock(commonDir, remove);
}
