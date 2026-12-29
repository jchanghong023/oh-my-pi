import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getWorktreesDir, hashPath, resolveWorktreeBase } from "@oh-my-pi/pi-utils";
import { cfgIsolationBackend, cfgWorktreeBase, cfgWorktreeClone } from "../task/settings";
import { parseIsolationBackend } from "../task/worktree";
import type { WorktreeBackend, WorktreeStart } from "./backend";
import { managedGitWorktrees } from "./git-managed";
import { resolveAvailableWorktreePath } from "./paths";

/** `/wt` resolves branch ownership under the repository lock before requesting a clean checkout. */
type GitWorktreeStart = WorktreeStart & { cleanSession?: { createBranch: boolean } };

/** Linked Git worktree implementation. */
export const gitWorktree = {
	async create({ repository, settings, branch, sourceCwd, baseCommit, keptChanges, cleanSession }: GitWorktreeStart) {
		const primaryRoot = repository.primaryRoot();
		const slug = branch.replaceAll(/[^A-Za-z0-9._-]+/g, "-");
		const base = cleanSession
			? (resolveWorktreeBase(cfgWorktreeBase.get(settings)) ?? path.dirname(repository.info().repoRoot))
			: getWorktreesDir();
		const basePath = path.join(base, `${slug}-${hashPath(primaryRoot)}`);
		const worktreePath = await resolveAvailableWorktreePath(basePath, await repository.worktrees());
		await fs.mkdir(path.dirname(worktreePath), { recursive: true });

		if (!cleanSession || cleanSession.createBranch) await repository.createBranch(branch, baseCommit, false);
		const result = await repository.worktreeAdd(worktreePath, `refs/heads/${branch}`, {
			detach: false,
			// Cloning the live tree can carry staged or untracked files into a session checkout.
			clone: !cleanSession && cfgWorktreeClone.get(settings),
			backend: cleanSession ? undefined : parseIsolationBackend(cfgIsolationBackend.get(settings)),
			keepChanges: keptChanges,
		});
		return {
			path: await fs.realpath(worktreePath),
			branch,
			clonedWith: result.clonedWith ?? undefined,
			cloneError: result.cloneError ?? undefined,
			sourceCwd,
			baseCommit,
			keptChanges,
		};
	},
	async inspect(wt) {
		const present = await Bun.file(path.join(wt.path, ".git")).exists();
		return {
			checkout: present ? vcs.git(wt.path) : null,
			branchRepo: vcs.git(wt.sourceCwd),
			missingBranchRepoMeansMoved: true,
		};
	},
	async remove(wt, moved) {
		const repository = vcs.requireGit(wt.sourceCwd);
		if (!(await repository.worktreeRemove(wt.path, true))) {
			throw new Error(`Failed to remove worktree ${wt.path}; branch '${wt.branch}' kept.`);
		}
		if (!moved && !(await repository.deleteBranch(wt.branch, true))) {
			throw new Error(`Removed worktree ${wt.path} but failed to delete branch '${wt.branch}'.`);
		}
	},
	managed: managedGitWorktrees,
	async locations(cwd) {
		const repo = vcs.git(cwd);
		if (!repo) return [];
		const source = repo.primaryRoot();
		return (await repo.worktrees()).map(wt => ({ root: wt.path, source }));
	},
} satisfies WorktreeBackend;
