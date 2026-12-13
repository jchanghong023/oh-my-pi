# Merged-resource cleanup

Applicability: after GitHub explicitly reports MERGED under [Section 12.1](../SKILL.md#121-entry-conditions), read this reference before any merged-PR worktree removal or local/remote branch deletion under Sections 12.2–12.4. These are the authoritative conditional cleanup details; ownership, eligibility, remote-deletion authorization, CLOSED_UNMERGED protection and the PR-session/short-metadata lock protocol remain in SKILL.md. Each PR worker cleans only its own eligible resources. Route worktree removal and local branch deletion through a root-cwd supervisor request holding the short repository metadata lock; never perform repository-wide cleanup or wait for unrelated PR workers.

### 12.2 worktree cleanup

Search by PR head branch, head SHA, and detached worktree created by this Skill. Removal additionally requires the positive ownership evidence of [Section 11.4](../SKILL.md#114-ownership-of-legacy-maintenance-worktree) (the skill marker in the worktree's administrative metadata); namespace membership alone is not proof:

Before any `git worktree remove`, confirm the worktree's HEAD commit equals
the PR's last known head SHA or is reachable from a ref that will be
retained; commits made on a detached worktree HEAD that exist on no branch
would become unreachable after removal even when the status is clean.

```text
skill-owned, clean, and HEAD at the PR head SHA or reachable from a ref that will be retained → git worktree remove <path>
skill-owned and dirty → MUST be retained and reported MERGED_BUT_DIRTY_WORKTREE
skill-owned with local commits unreachable from any retained ref → MUST be retained and reported MERGED_BUT_UNPUSHED_HEAD
ownership unproven → MUST be retained and listed in the report
```

Forced deletion is absolutely prohibited.

`git worktree remove` already clears that worktree's own administrative record; do NOT run a repository-wide `git worktree prune` here — it would also clear other worktrees' stale administrative records. If stale-metadata pruning is ever needed, treat it as a separate step the owner explicitly requests; never perform it automatically during merged-PR cleanup.

### 12.3 Local branch cleanup

Deletion can only be done if the following conditions are met at the same time:

```text
PR == MERGED
The local branch clearly corresponds to the PR
The local branch has no local commits added after the PR merge.
No worktree is in use
```

Shared precondition with 12.4: before deleting any branch (local or remote), enumerate all OPEN PRs; if another open PR references the branch as head or base branch (per [Section 8.3](../SKILL.md#83-the-same-head-branch-corresponds-to-multiple-open-prs) / [Section 9](../SKILL.md#9-dependencies-and-execution-order)), retain the branch and report `MERGED_BRANCH_STILL_REFERENCED` instead of deleting.

Note that the upstream may use squash merge, and `git branch -d` may fail due to "not fully merged" - you cannot simply judge that the branch is still valuable. Should be compared to:

```text
local branch tip
PR last known head SHA
```

It can be deleted when they exactly correspond and the GitHub PR has been clearly MERGED; the local branch cannot be deleted when a new commit is generated after the PR merge.

### 12.4 Remote branch

Remote deletion authorization remains in [Section 12.4](../SKILL.md#124-remote-branch).

Apply Section 12.3's shared OPEN-PR head/base-reference check before any explicitly authorized remote deletion; retain referenced branches as `MERGED_BRANCH_STILL_REFERENCED`.
