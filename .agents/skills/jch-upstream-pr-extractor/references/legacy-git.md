# Older-Git compatibility branches

Read this after the [Git version probe](../SKILL.md#41-git-capability-prerequisites) for Git < 2.7 source discovery and Git < 1.8.5 synchronization and push. All supported versions use the [same fixed sibling clone](../SKILL.md#11-use-one-fixed-sibling-clone).

### 3.2 Specify `--branch`: older-Git workspace discovery

With older Git, do not run `git worktree list --porcelain`: identify the current repository's branch using
`git symbolic-ref -q HEAD` and read any already-known independent checkout's
branch in its own directory. Inspect existing linked-worktree administrative
records and their `.git` pointers read-only if present; do not invent a source
workspace or omit known uncommitted changes just because porcelain is unavailable.

Continue with the corresponding-worktree decisions and source-read-only rules in [SKILL.md Section 3.2](../SKILL.md#32-specify---branch).

## 15. Synchronize upstream before submission: Git < 1.8.5

Follow the upstream fetch, relevance decisions, and endpoint/lease protections in [SKILL.md Section 15](../SKILL.md#15-synchronize-upstream-before-submission).

On Git < 1.8.5, rebase only branches that have never been pushed. Once a PR
branch is published, preserve its history and append necessary fixes; when
reconciliation with upstream is essential, merge the verified latest upstream
tip only if the contribution rules allow merge commits, then repeat the
lightweight check and use an explicit fast-forward push. If those rules
require rewriting published history, report that specific capability conflict
without attempting an unsafe force push or silently changing the rules.

### 17.5 Force-push lease record: Git < 1.8.5

Keep the record and follow every endpoint and remote-tip inspection rule in [SKILL.md Section 17.5](../SKILL.md#175-force-push-lease-record).

On Git < 1.8.5 the record still binds endpoint identity and remote-tip
inspection, but force pushes are unavailable. Incorporate foreign commits
without rewriting published history and push only fast-forward updates to the
explicit endpoint/refspec. A concurrent non-fast-forward advance must fail
and be investigated, never overridden.
