---
name: jch-upstream-pr-convergence
description: >-
  Maintain my existing upstream PRs through parallel per-PR workers with one fixed sibling clone per repository and serial local verification. Clean eligible merged resources, synchronize upstream, resolve conflicts, and repair in-scope CI/build/test issues without changing PR intent or running local tests. Each invocation is bounded, stateless, idempotent, and suitable for unattended scheduling. Never merge, modify upstream, or decide for maintainers; close/reopen is only an authorized required-CI retrigger fallback. Explicit user invocation only.
disable-model-invocation: true
---

# Convergence and maintenance of the PR submitted by me to the upstream

## Scripted write window

For checkout-dependent work, use the deployed
`scripts/workflow.py --repo ABS_SOURCE --pr PR_NUMBER --budget REMAINING_SECONDS --clone-url VERIFIED_UPSTREAM_FETCH_URL`.
`ABS_SOURCE` is the canonical source repository root. Omit `--clone-url` only
for eligible legacy cleanup in the source or for checkout-independent branch
preparation and push in the verified clone (`--repo ABS_CLONE`). Give each
session only the time left in the invocation, never a fresh 900-second budget.
The main agent schedules the checkout slot but never owns a write session.
Keep the worker's stdin/stdout session open between decisions and send JSON-line
requests only after `LOCKED`; in clone mode it includes `path` and `created`.

- `{"action":"run","cwd":"ABS_CLONE","timeout":20,"argv":["git","status","--short"]}`
  runs explicit argv without a shell, returning stdout, stderr, actual exit
  code, elapsed seconds, and COMPLETED/TIMEOUT. Paths and relative `PATH`
  entries resolve from the request's cwd; Windows also applies `PATHEXT`.
  Clone mode permits only the fixed checkout. This is a generic supervisor:
  Section 16 limits commands, including any hooks or subprocesses they run.
- `{"action":"owned","cwd":"ABS_SOURCE","timeout":30,"path":"ABS_LEGACY_WORKTREE","pr":"123"}`
  checks a legacy worktree's repository, marker, path, detached HEAD, dirt,
  and session PR. OWNED is not permission to delete; apply Section 12 first.
- `{"action":"push","cwd":"ABS_CLONE","timeout":60,"url":"VERIFIED_PUSH_URL","branch":"PR_BRANCH","expected_sha":"RECORDED_REMOTE_SHA","head_sha":"VERIFIED_LOCAL_SHA"}`
  pins the lease and uses the explicit local commit, never shared `HEAD`.
  Send it in a checkout-independent push session after releasing the slot.
  The script does not decide whether a push is authorized.
- `{"action":"close"}` or EOF closes the session. Malformed input, exhausted
  budget, or lock contention can block the session; a timed-out command stops
  it with exit 1 and reports TIMEOUT with captured output. Do not retry in a
  fresh time budget.

Never launch detached writers. The supervisor contains foreground commands
and their children (on Windows, in a kill-on-close Job Object). Before
releasing its locks, it aborts only an unfinished detached rebase it started
from an initially clean, positively owned checkout. It never aborts an older
rebase or one in an unowned checkout. RECOVERED confirms a completed abort;
RECOVERY_FAILED names the affected path and preserves the remaining state.
The original budget reserves 20% (at most 30 seconds) for this cleanup.
After unexpected supervisor loss, verify protected child processes have
stopped before attempting another session. Keep all lock files stable.

The launcher uses finite Windows waits so console interrupts can be dispatched
even if the launched target ignores them; it kills and reaps that target before
returning 130. This covers both direct business-code launch and bootstrap delegation.
Startup errors and interrupt diagnostics use Chinese for the human-facing launcher;
the business helper's JSON records remain English model-facing output.

The helper checks Git 2.5+ before acquiring the lock or starting writes. A
full convergence pass still needs Section 7.1's newer capabilities or its
documented alternatives; the helper's lower floor does not authorize an
unsupported full workflow.

## 1. Goals and Responsibility Boundaries

Maintain existing owned upstream PRs without changing their original intent.
The fork's PR branch is writable; upstream is not. Acceptance, architecture/API
direction, additional test requirements, breaking changes, review/approval,
merge method, merge queue and final closure belong to upstream maintainers.
Technical readiness never authorizes automatic merge.


## 2. Calling method

Call name:

```text
jch-upstream-pr-convergence
```

Only explicit user invocation is allowed. The following parameters may be specified:

```text
jch-upstream-pr-convergence No parameters: all Open PRs in the current repository submitted by me
jch-upstream-pr-convergence #123 Only maintain the specified PR
jch-upstream-pr-convergence #123 #128 #141 Maintain multiple specified PRs
jch-upstream-pr-convergence all All upstream open-source PRs that the current GitHub user can locate and maintain
```

`all` enumerates target repositories via the authenticated user's PR search (PRs authored by the current user across GitHub) plus the known fork list available in the current environment, then applies the rules above per repository. In `all` mode, the final report (Section 23) is grouped per repository with one global summary at the top.

If a code repository cannot be safely located in the current environment, don't guess: skip the repository and explain in the report what information is missing, and continue processing the remaining repositories; if none can be located, the overall status is AUTO_BLOCKED. Explicit parameters (PR number or all) are recommended for scheduled calls to avoid relying on the current directory of the session.

---

## 3. Authorization scope

Calling this Skill means that it is allowed to execute in compliance with the security rules of this Skill:

```text
fetch
Create or reuse the one fixed sibling clone
Record clone ownership and create stable coordination files (Sections 11 and 21.5)
rebase
resolve conflicts
Modify PR branch code
Fix tests/CI
Create necessary commits
push (including --force-with-lease)
Rerun CIs that have permission to rerun
close/reopen your own open PR solely to retrigger required CI: prefer `gh run rerun` when the current user is permitted to rerun; use close/reopen only when a required check genuinely needs retriggering and rerun is not permitted (fallback ordering shared with jch-upstream-pr-extractor; this is not a closure decision — final close/merge decisions remain with the maintainer)
Delete a local worktree that is confirmed to be merged and is safe
Delete local PR branch with confirmed merge and no additional local work
```

The following actions are not included in the scope of automatic authorization:

```text
merge PR
close/reopen a PR for any purpose other than retriggering required CI on your own open PR (including final closure or pushing a PR out of review)
Modify Draft status / PR base / PR title / body / label / milestone / assignee
approve / dismiss review
Automatically request review from maintainer
Automatically resolve maintainer's review conversation
Delete remote PR branch
Modify upstream repository
Bypass branch protection
Modify other people's PRs
```

---

## 4. Basic principles

### 4.1 The upstream maintainer has the final say

Apply Section 3's authorization boundary even when CI is green and conflicts
are absent. Do not make acceptance or design decisions for maintainers.

### 4.2 Prioritize maintaining the original intention of the PR

Limit changes to upstream adaptation, explicit PR defects, in-scope technical
review requests and CI/build/test/lint repairs. No unrelated refactor, formatting
overhaul, dependency/architecture change, feature or bug fix. Significant scope
expansion → stop modification, report AUTO_BLOCKED (human decision required)
with the reason.

### 4.3 Project rules take precedence over the default value of this Skill

Read applicable project rules and development/testing/contribution/security
documentation before maintaining PRs. For a long-term fork, include `AGENTS.md`
and `fork.md` as required by that project's agreement.

Required authority document missing → stop PR modification, report AUTO_BLOCKED
(human decision required), name the missing document and its fact-based required
content. Do not create authoritative requirements during unattended maintenance;
resume next call after the user supplies them.

Explicit upstream requirements override defaults: no force push, merge upstream
instead of rebase, squash, signed commits and DCO MUST be honored.

---

## 5. Final state model

Each PR receives one observed final state:

### READY_FOR_UPSTREAM

Correct code, no conflict or code-level GitHub blocker, CI passed under Section 22,
review satisfied or not required, no remaining automatic technical work.
Only maintainer merge or an existing merge-queue turn remains.

### WAITING_UPSTREAM

No further automatic code change is needed; wait for review/re-review, approval,
CLA, workflow approval, queue entry, conversation resolution, manual confirmation
or required freshness on a continually advancing upstream. Do not manufacture
code changes to resolve an external dependency.

### WAITING_CI

Current-head CI has not concluded. Section 17.5 ends this PR's pass without
polling; old-head failure/cancellation/pending/success never determines this state.

### AUTO_BLOCKED

Automation cannot safely proceed: undecidable conflict, architecture/design/scope
decision, missing secrets or push permission, unmet signing, concurrent branch
change, or third-party/upstream CI requiring local action (Section 17.1).
Give the explicit blocker; decisions requiring a human are labeled
`AUTO_BLOCKED (human decision required)`.

### CLEANED

GitHub confirms merged and eligible local resources have actually been cleaned.

### CLOSED_UNMERGED

`state == CLOSED` and `merged == false`: report only; retain branch and every
worktree under Section 12.5.

---

## 6. Overall process

The main agent MUST act only as a dispatcher: launch discovery, assign worker
tasks, route dependency handoffs, schedule the exclusive checkout/verification
slot, and delegate report assembly. It MUST NOT
personally diagnose PRs, classify readiness, fetch, clean, rebase, edit, verify,
commit, push, rerun CI, or take over a worker's implementation.

1. Assign read-only discovery to a discovery worker. It locates repositories,
   authenticates, enumerates selected open and cleanup-eligible PRs, reads project
   rules, and returns a manifest: canonical paths, PR URLs/numbers, verified
   head/base identities and SHAs, same-head aliases, dependency edges, and any
   missing authority or isolation prerequisite. Use GitHub/read-only Git facts;
   discovery must not fetch or change refs/worktrees.
2. Dispatch one end-to-end worker per PR, submitting all independent runnable PRs
   together without a skill-defined concurrency cap. Do not delegate only diagnosis
   and retain a central writer. If the host cannot start every task immediately,
   fill all available slots and launch queued tasks as slots free; never wait for
   a whole batch or every PR's diagnosis before another independent PR can progress.
3. Each worker owns its PR's fresh facts, diagnostics, merged-resource cleanup or
   open-PR convergence, local verification, exact-lease push, CI/review decisions
   and final observed classification. It reads this skill and conditional
   references itself and returns Section 21.2's evidence handoff.
4. Dispatch dependent writers only after their prerequisite handoffs are safe
   under Section 9. Same-head alias PRs get read-only workers plus one designated
   write owner under Section 8.3, never competing writers.
5. Assign final report assembly to a reporting worker using all worker handoffs;
   relay its report through the caller channel. The dispatcher does not invent
   statuses, silently omit PRs, or repeat technical work.

If task/subagent support is unavailable, report AUTO_BLOCKED (parallel worker
execution unavailable); never silently fall back to main-agent or serial
end-to-end execution. Each pass remains idempotent, interruptible and
reconstructible without a persistent business-state database.

### 6.1 Unattended and scheduled call model

Each invocation is a bounded NO-WAIT scan. Discovery supplies one invocation
deadline, at most 15 minutes from invocation start; every task and supervisor uses
only its remaining time. The wall-clock budget is a hang safeguard, not a target
duration or a separate allowance per PR. Pending current-head CI → WAITING_CI for
that PR (Section 17.5); results continue on the next scheduled invocation at the
user's chosen interval. On exhaustion, each worker completes or safely discards
its current atomic rebase/push step within its existing recovery reserve and
returns observed progress. Do not abandon live supervised writers when reporting.

AUTO_BLOCKED / WAITING_* for one PR does not terminate the remaining PRs.
Authentication/permission/network/API-limit failure → stop the current action,
retain completed work in the fixed clone, report AUTO_BLOCKED (external dependency
unavailable); do not immediately retry. Resume naturally on the next invocation.

Overlapping writers for the same PR are excluded by Section 21.5's nonblocking
PR lock, not a whole-repository write barrier; Section 15's exact lease
independently protects remote commits. Deliver the full report through the caller
channel only. Unattended execution does not expand Section 3's authority or permit
maintainer-facing communication.

---

## 7. Environment recognition

First check:

```text
git/gh/GitHub login status
Current repository / current remotes / current branch
git worktree
```

Don't assume:

```text
origin == user fork
upstream == open source upstream
main == default branch
```

It must be judged based on the actual Git remote and GitHub repository parent information to identify:

```text
UPSTREAM_REPO / FORK_REPO
UPSTREAM_REMOTE / FORK_REMOTE
DEFAULT_BASE
AUTHENTICATED_USER
```

If it cannot be determined reliably: stop writing and output AUTO_BLOCKED.

### 7.1 Git capability prerequisites

The command forms in this Skill assume the newest options cited below; check the floor before any write operation rather than failing mid-flow:

```text
git rev-parse --git-common-dir                  Git >= 2.5
git worktree list --porcelain                   Git >= 2.7
git worktree remove <path>                      Git >= 2.17
git rebase --rebase-merges                      Git >= 2.18
git range-diff                                  Git >= 2.19
git checkout --no-overwrite-ignore              Git >= 2.23
git push --force-with-lease=<ref>:<sha>         Git >= 1.8.5
```

The full command set's floor is Git 2.23 (the newest option cited; the other commands have lower per-command floors). The scripted write-window helper has a hard Git 2.5 floor and AUTO_BLOCKs below it before taking the lock. Before the first write operation of a call, probe `git --version`; on Git 2.5 through 2.22, either use a documented older-Git alternative with identical boundaries — for example, before 2.17 remove a skill-owned clean worktree by deleting its directory and its administrative record `$GIT_COMMON_DIR/worktrees/<name>/` instead of `git worktree remove`, before 2.19 replace `range-diff` with a full patch comparison of both ranges, and before 2.23 verify that checkout cannot overwrite ignored untracked files instead of using `git checkout --no-overwrite-ignore` — or stop with a clear report naming the missing capability. Never start a write flow the local Git cannot finish.

This skill operates on the owner's maintenance machines with modern Git and `gh`, outside the repository's CentOS-7 Git 1.8.3.1 baseline; on older Git the probe-and-stop gate above is the only supported behavior.

---

## 8. PR discovery and writing qualifications

### 8.1 Discovery ranges and fields

By default, only:

```text
author == authenticated GitHub user
state == OPEN
```

At the same time, get the recently associated MERGED / CLOSED PR for worktree cleaning: recently = updated within the last 30 days (best-effort; leftover worktrees are still found by the namespace rule in Section 11.4).

Each PR gets at least:

```text
PR number / PR URL / title / state / draft
base repository / base branch / base SHA
head repository / head branch / head SHA
mergeability / merge state
review decision
required checks / all current checks
review threads
updated time
```

You must also confirm whether the current user really has head branch push permission; you cannot directly assume that you can push just because the PR author is himself.

### 8.2 Only process PRs that I can safely modify

All of the following conditions must be met to automatically write:

```text
The PR author is the current user
head branch belongs to the current user writable repository
The current user has push permissions
```

In other cases, only read analysis is allowed and push is not allowed. For example:

```text
maintainer moved the PR branch to upstream
Other contributors take over the branch
head repository deleted
```

Neither can be automatically rewritten.

### 8.3 The same head branch corresponds to multiple Open PRs

When the same head branch backs multiple Open PRs, compare the bases of all these PRs before any rewrite, and act by which case holds:

```text
Any two PRs differ in base (base repository or base branch)
→ Rewriting the head branch changes the branch every PR sees, in a way
  that cannot be validated per PR against each different base
→ MUST NOT rewrite automatically
→ AUTO_BLOCKED

All PRs share exactly the same base, and no semantic conflicts are expected
→ A single rewrite of the head branch updates all these PRs consistently
→ Automatic rewriting is permitted under the other rules of this Skill
```

The discovery manifest designates one selected PR as write owner for each
identical `head repository + head branch`; alias workers remain read-only, receive
its result, and independently classify their own current checks/review. Validate
all open alias bases, including aliases outside the requested subset, before a
rewrite. A shared-head group never gets multiple writers because its PR numbers differ.

---

## 9. Dependencies and execution order

The discovery worker establishes cross-PR dependency and shared-head relationships
before dispatching writers; it does not assume every PR is independent. This is
not a barrier requiring every PR's CI/review/diff diagnosis to finish first.

### 9.1 Explicit stacked PR

```text
PR-B base == PR-A branch
```

Then `A → B` is an explicit dependency: A's worker completes its relevant
synchronization/push before B's worker starts a dependent rewrite. Other PRs
continue in parallel. WAITING_CI/WAITING_UPSTREAM on A does not itself block B if
A's verified current head is usable; an unsafe or missing parent handoff blocks
only its dependent children.

### 9.2 Implicit stacked PR

Multiple PRs point to main, but in fact PR-B branch contains all commits of PR-A. It can be judged by commit ancestry:

```text
A_HEAD is ancestor of B_HEAD
```

If the relationship is unique and clear, it can be determined that `A → B`: After maintaining A, migrate B's unique commits to the updated A.

For an unambiguous implicit stack, MUST read [history-maintenance.md](references/history-maintenance.md#92-implicit-stacked-pr) before maintaining A or recording the parent/child pre-rewrite baseline, and before migrating B's unique commits. It contains the transplant boundaries, rebase method, and semantic-range checks in Sections 9.2, 13.3, and 14.

You cannot judge dependency just because the same file has been modified, the title is similar, or the PR body mentions another PR. When it is unclear, do not automatically rewrite stacked history.

For either stack form, the parent worker must preserve and hand off the old head,
the verified current/pushed new head, base identity, semantic-range evidence, and
the fixed clone path if work was retained locally. Before rewriting a parent
in an implicit stack, record the child's original head and unique-commit
boundary under the history reference.
The child fetches the exact verified parent head in the fixed clone and
rechecks its own head/base before writing. Do not infer a successful
parent push from an agent's completion message, copy uncommitted parent files,
or serialize unrelated PRs behind the stack.

---

## 10. Read-only diagnostics first

Each PR worker completes its own read-only diagnosis before modifying its PR.
Classify it into at least one category:

```text
READY
BEHIND_BASE
MERGE_CONFLICT
CI_FAILED / CI_PENDING
CHANGES_REQUESTED / REVIEW_REQUIRED
WORKFLOW_APPROVAL_REQUIRED
UPSTREAM_CI_BROKEN
HEAD_CHANGED
BRANCH_UNAVAILABLE
PERMISSION_BLOCKED
STACKED
```

Independent workers do not wait for other PRs' diagnostics. Actual dependency
and shared-head ordering still applies, and checkout-dependent writes must
acquire the exclusive slot (Section 21).

---

## 11. Fixed sibling clone and user workspace protection

### 11.1 Hard Rules

NEVER checkout, reset, or rebase a user worktree for maintenance. The only
maintenance checkout is `<source-parent>/<source-name>-pr-clone`, beside the
repository's canonical main checkout. It is shared with the extractor skill.
Never create another checkout, clone, or worktree for a PR; existing legacy
worktrees may only be inspected or cleaned under Section 12.

### 11.2 Initialize or reuse the clone

Only a PR worker with a local action to perform starts the supervisor
described under **Scripted write window**, after obtaining the exclusive slot
(Section 21). In clone mode, the supervisor locks `<clone>.lock` before opening
the checkout. It creates the clone from the verified, credential-free upstream
fetch URL only if the path is absent, without checking out files or linking to
the source repository. A foreign clone, occupied path, symlink, identity
mismatch, or contended lock blocks this workspace; never pick a different path.

The shared ownership marker is `.git/jch-upstream-pr-extractor/clone.json`
inside the clone: `{"source":"ABS_CANONICAL_SOURCE","upstream_url":"VERIFIED_FETCH_URL"}`.
Check the marker and origin fetch endpoint before use. `origin` in this clone
is not the authorized fork push endpoint. Resolve and verify the actual
authorized push endpoint separately.

### 11.3 Checkout and handoff

Fetch the fork and base in the clone, use explicit refs/SHAs (not shared
`FETCH_HEAD`), and check out the fresh PR head detached using
`git checkout --detach --no-overwrite-ignore <PR_HEAD_SHA>`. On reuse, require
a clean checkout with no in-progress operation before switching and prove
no unpublished detached commit will be lost. Do not discard, stash, clean,
or overwrite prior state. Only the confirmed owner may resume unfinished work
under the slot; otherwise report AUTO_BLOCKED for the affected checkout
operations. A new no-checkout clone has no checked-out files; initialize its
checkout as above.

Store a useful completed detached result in a PR-specific ref, such as
`refs/jch-pr-convergence/pr-<number>`, before handing off the checkout. Preserve
its exact verified SHA and lease snapshot for push. Do not replace a previous
unpublished result without confirming it has been incorporated or is obsolete;
preserve uncertain work and report it. Close the supervisor and confirm its
children have stopped before releasing the slot. Keep the fixed clone even
after all selected PRs finish.

### 11.4 Ownership of legacy maintenance worktree

It is normal for scheduled calls to be interrupted. Namespace membership alone never proves ownership: a user-created worktree under `../.pr-maintenance/<repo>/` must not be treated as this Skill's resource. Ownership is decided only by positive evidence:

```text
Legacy marker, recorded when an older version created a worktree in
../.pr-maintenance/<repo>/:
$GIT_COMMON_DIR/worktrees/<name>/jch-pr-convergence.json
(locate the directory by running `git rev-parse --git-dir` from that
worktree and resolving any relative result there), containing at least
the creation timestamp and the PR number.

detached worktree under the ../.pr-maintenance/<repo>/ namespace
+ marker file present → owned by this Skill
  → clean: clean only according to Section 12
  → dirty: keep and list in report
+ no marker file → ownership unproven
  → never reused for writes, never deleted
  → keep and list in the report

any worktree outside this namespace
→ never used or deleted by this skill
```

The marker is positive ownership evidence, never sufficient deletion permission:
apply Section 12's merge, cleanliness and reachability checks as well. Absence
preserves user data; the stateless rerun model never guesses ownership by namespace.

---

## 12. Cleanup of merged PRs

### 12.1 Entry conditions

Each merged-PR worker first handles its PR's `state == MERGED`. Only GitHub's
explicit MERGED state permits automatic cleanup; branch existence, reachability
from main, or the PR page's appearance do not prove merge. Other PR workers need
not wait for unrelated cleanup; route shared metadata removal through the short
repository lock and apply all Section 12 reference checks.

### 12.2 worktree cleanup

Before removing any merged-PR worktree, MUST read [merged-cleanup.md, Section 12.2](references/merged-cleanup.md#122-worktree-cleanup) and apply its ownership, cleanliness, HEAD reachability, retention/reporting, and administrative-record restrictions.

### 12.3 Local branch cleanup

Before deleting any merged-PR local branch, MUST read [merged-cleanup.md, Section 12.3](references/merged-cleanup.md#123-local-branch-cleanup) and apply its branch identity, local-commit, worktree-use, open-PR reference, and squash-merge checks.

### 12.4 Remote branch

By default, the remote PR branch in the fork is not automatically deleted. If GitHub or upstream automatically deletes it, accept the status quo. Automatic deletion is only enabled if explicitly requested by the user.

If remote deletion is explicitly requested, MUST read [merged-cleanup.md, Sections 12.3–12.4](references/merged-cleanup.md#124-remote-branch) before deleting; the shared open-PR reference precondition applies.

### 12.5 Closed-but-unmerged PR

PR for `state == CLOSED` and `merged == false`:

```text
Do not delete branch
Do not delete user worktree
No force push
Report only (final state CLOSED_UNMERGED, Section 5)
```

Because it might have been reopened, still has unsaved development work, or is dependent on other PRs.

---

## 13. Base synchronization and rebase

### 13.1 Snapshot and latest head

Record a snapshot before starting rebase. All decisions are based on the snapshot:

```text
EXPECTED_HEAD_SHA
LATEST_BASE_SHA
OLD_MERGE_BASE
```

The PR head may be updated by the user, other automation, or an upstream maintainer, so you MUST fetch the fork before starting modifications, use the actual remote PR head, and MUST NOT start from a stale local branch.

GitHub's "Allow edits from maintainers" may allow upstream maintainers to push directly to fork branches. These commits must be regarded as the current official content of the PR and must not be rolled back, overwritten, or discarded by the maintainer's new commits.

### 13.2 When to rebase

Default: when the base advances before final upstream approval, rebase onto
the latest base. Do not rewrite solely to chase a newer SHA when required review
is satisfied, CI is green, no conflict exists, GitHub permits merge and protection
does not require freshness: preserving approval and merge readiness takes priority.

Synchronize when conflicts, required up-to-date protection, an explicit maintainer
request, CI requirements or upstream-induced incorrect PR behavior require it.
Obey project no-force-push rules: use its permitted base-into-head merge method,
or AUTO_BLOCK if required rebase cannot be pushed safely.

### 13.3 rebase method and commit processing

When Section 13.2 selects a rebase, MUST read [history-maintenance.md, Section 13.3](references/history-maintenance.md#133-rebase-method-and-commit-processing) and Section 14.2 before recording the pre-rebase semantic baseline or starting the rebase. It contains the linear/stacked/merge-history methods and commit, signing, and DCO restrictions.

---

## 14. Conflict resolution

### 14.1 Principles

If rebase conflicts occur, MUST read [history-maintenance.md, Section 14.1](references/history-maintenance.md#141-principles) before resolving them; apply its original-intent/upstream-behavior checks.

### 14.2 Semantic verification and range-diff

Before any rebase or stacked-child migration, MUST read [history-maintenance.md, Section 14.2](references/history-maintenance.md#142-semantic-verification-and-range-diff) and record its pre-rewrite baseline. After the rewrite, apply its semantic range comparison before pushing.

### 14.3 High-Risk Conflict Categories

Before resolving a high-risk conflict, MUST read [history-maintenance.md, Section 14.3](references/history-maintenance.md#143-high-risk-conflict-categories) and apply its category-specific restrictions and source/generator/lockfile handling.

---

## 15. Push security

Rebase will rewrite the commit SHA, so push must use force-with-lease binding the snapshot value:

```bash
git push \
  --force-with-lease=refs/heads/<branch>:<EXPECTED_HEAD_SHA> \
  <verified-single-fork-push-url> \
  <VERIFIED_LOCAL_SHA>:refs/heads/<branch>
```

Resolve the actual push destination, including Git URL rewrite rules, and verify that it is the PR's writable head repository. Use that single verified URL for every push; a named remote may have multiple push URLs and fan out to repositories outside the authorized scope.

`git push --force` is prohibited.

The lease protects the remote branch only. Use the PR's verified, retained
local commit as the source, not shared `HEAD`. Do not hold the checkout slot
during the push. Keep the dependency/shared-head write owner unchanged through
push and post-push classification; eligible legacy Git metadata writes continue
to use the short repository lock (Section 21.5).

Before actually pushing: Re-fetch PR head. If remote head != EXPECTED_HEAD_SHA, it means someone modified the PR during maintenance:

```text
MUST NOT push
Discard the current rewrite results
Restart analysis from new remote head
```

Cannot attempt to overwrite new commits.

If force-with-lease fails: concurrent modification protection is considered to be in effect normally. Operation: fetch, read new head, re-diagnose; must not be changed to `--force`.

Re-read the GitHub PR after the push is successful, and do not continue to rely on the mergeability / review state / CI state before the push - they may have expired.

---

## 16. Local verification strategy

All local verification runs serially in the exclusive slot, even when no
checkout is needed, including after rebases and CI repairs. Only formatting,
static checks, and compile-only commands are allowed. Scope them to the affected
code and record commands, exit codes, and the resulting verified commit SHA.
Commit formatting changes before establishing final verification evidence.

NEVER run local tests (unit, smoke, integration, end-to-end, or otherwise),
runtime reproductions, or benchmarks. Use only supported test-free commands
and hook modes. If an upstream rule requires a local test execution or prohibits
the test-free alternative, report AUTO_BLOCKED rather than bypass the rule.
State that tests were not run locally. Remote CI remains the source for
upstream merge gates; the no-wait rule is unchanged.

---

## 17. CI maintenance

### 17.1 Attribution first

When existing check conclusions show a failure for the current PR head SHA, MUST read [ci-failures.md](references/ci-failures.md#171-attribution-first) before failed-job diagnosis, attribution, repair, or rerun. It contains the failure categories and conditional workflow in Sections 17.1–17.4 and 17.7.

### 17.2 Upstream own CI is damaged

For a suspected unrelated failure, apply [ci-failures.md, Section 17.2](references/ci-failures.md#172-upstream-own-ci-is-damaged) before attributing it to upstream.

### 17.3 Log and current head SHA

Before diagnosing a failed current-head job, read [ci-failures.md, Section 17.3](references/ci-failures.md#173-log-and-current-head-sha) for failed-job/step/error evidence requirements.

If the PR is pushed again, the failed / canceled / queued / success of the previous workflow all belong to the old head, and can only be based on the check runs corresponding to the current PR head SHA.

### 17.4 Fix Loop

For a failed-current-head repair, apply [ci-failures.md, Section 17.4](references/ci-failures.md#174-fix-loop), subject to Section 17.5's no-wait rule and cumulative re-push limit.

### 17.5 No waiting for CI and re-push limit

This Skill does not wait for CI within the call:

```text
Only read the existing check conclusions of the current head SHA
There is still pending / queued → mark WAITING_CI, this call ends for the PR
The result is read and continued by the next scheduled call (fix chain is completed across calls)
No polling and waiting, no frequent calls to the GitHub API
```

The identification of suspected stuck does not rely on the local status and directly reads the duration on the GitHub side: when the check of the current head is queued or runs for an abnormally long time (for example, there is no conclusion for more than 2 hours), the suspected CI stuck is marked in the report, and the status is still WAITING_CI.

Self-healing re-pushing upper limit:

```text
The same PR may be automatically repaired and re-pushed at most 3 times per repair chain across calls (Section 20.1).
(May only occur if CI fails quickly and has concluded)
Still failed after the third re-push → AUTO_BLOCKED, truthfully explain the remaining issues
→ Later scheduled calls report the blocker without resetting the limit; manual intervention is required before further automatic repair pushes. A current head pushed by the user after the block starts a new repair chain at 0/3 (Section 20.1); scheduled or automatic pushes never reset it.
```

### 17.6 It is prohibited to reduce quality for the sake of green CI

Absolutely prohibited:

```text
Delete failed tests / skip test / xfail tests that should have passed
Lower lint level / turn off type check
Delete required workflow/modify branch protection
Swallow exception / comment out code path
Expand timeout to cover up deadlocks
Bypass security checks/false test results
```

Unless the upstream maintainer explicitly requires this modification and this is the correct design of the PR itself.

### 17.7 rerun discipline

Before rerunning failed current-head CI, MUST read [ci-failures.md, Section 17.7](references/ci-failures.md#177-rerun-discipline) and apply its transient-evidence and GitHub-attempt restrictions; authorization remains in Section 3 and security/permissions in Section 17.8.

### 17.8 fork workflow security and CI permissions

You must not modify the `pull_request` / `pull_request_target` / `permissions` / `secrets` / token permissions to bypass the GitHub security model in order to obtain secrets for a fork PR.

If the workflow requires the upstream maintainer to click Approve and run: status WAITING_UPSTREAM, don't keep creating new commits trying to trigger CI.

---

## 18. Review and PR metadata

### 18.1 Check review status

Read review decision, changes requested, required reviewers, unresolved
conversations and maintainer comments alongside CI.

### 18.2 Technical review automatic implementation

Clear, local technical requests within the PR's goal may be implemented
automatically (renamed call, null check, formatter, missing boundary test).
These repair pushes share Section 17.5's per-chain limit of 3; they do not
receive a separate allowance.

### 18.3 Design review requires manual work

Architecture, public API, scope, core design, behavior or product decisions
→ AUTO_BLOCKED (human decision required); accurately summarize the request.

### 18.4 Do not automatically talk to maintainers on behalf of users

Apply Section 3's communication/review restrictions. If repaired code needs
reviewer confirmation, report WAITING_UPSTREAM rather than commenting,
requesting review or resolving conversations automatically.

### 18.5 CHANGES_REQUESTED and Draft

CHANGES_REQUESTED still means waiting for upstream re-review even after local
repairs; never claim full merge readiness. Draft PRs may receive rebase/conflict/CI
repairs, but retain Draft in the report and do not mark Ready for Review.

### 18.6 Metadata and merge queue

Title/body/labels/milestone/assignees/reviewers/base/draft changes require explicit
user authorization. Prepare technical queue eligibility only; queue entry also
requires explicit user authorization and upstream contributor permission.

### 18.7 No automatic merge

All technical gates satisfied → READY_FOR_UPSTREAM, never `gh pr merge`.
---

## 19. Race handling during runtime

### 19.1 base changes again during maintenance

The upstream base may continue to be updated during maintenance; the base will be re-fetched every time across calls, without memory. Check the current base SHA again before making the final decision:

```text
base unchanged → continue with final determination
base changed + upstream requires up-to-date → synchronize again and re-enter closed loop
base changed + not required up-to-date + PR approved / CI green / no conflict
→ Avoid destroying existing approval just to chase SHA
```

### 19.2 Highly active upstream

If upstream base advances each time it is called, resulting in repeated rebase → push across calls, do not chase endlessly. As long as GitHub currently allows merge and branch protection does not require the latest base, you can enter READY_FOR_UPSTREAM and no longer rewrite to catch up with the latest. If the latest is explicitly required but upstream keeps changing: WAITING_UPSTREAM (upstream activity is too fast), maintenance will continue next time.

### 19.3 PR merged/closed

- `state -> MERGED` is found during maintenance: immediately stop rebase/fix/push on this PR and move to merged cleanup (Section 12);
- `state -> CLOSED` and `merged == false`: Stop all write operations immediately, no reopening, no push, only reporting. This covers PRs closed by others; it does not restrict the close/reopen that retriggers required CI on your own still-open PR (Section 3).

### 19.4 head branch deleted

When the head repository/branch of Open PR no longer exists, you must not re-create the branch yourself. Unless it is 100% certain which exact head SHA should be recovered from and this is a clear expectation of the user. Default AUTO_BLOCKED.

---

## 20. No progress protection and commit discipline

### 20.1 Fact Fingerprint

This Skill must not repeat the same operation indefinitely. Build the current fact fingerprint for each PR:

```text
HEAD_SHA / BASE_SHA
FAILED_REQUIRED_CHECKS
ERROR_SIGNATURE
REVIEW_DECISION
MERGE_STATE
```

If after performing an automated action the state returns exactly to the same fact fingerprint: the same action must not be performed mechanically again and should be re-attributed or marked AUTO_BLOCKED.

When comparing fingerprints for this no-progress rule, exclude HEAD_SHA: every repair push creates a new HEAD_SHA, so compare FAILED_REQUIRED_CHECKS, ERROR_SIGNATURE, REVIEW_DECISION and MERGE_STATE only — a PR returning to the same failure signature after a repair push has made no progress even though HEAD_SHA changed. Additionally, count cumulative automatic repair pushes across invocations from the GitHub-visible PR history. Only commits carrying the `Convergence-Repair:` trailer in Section 20.3 count; because Section 20.3 requires one repair-trailer-bearing commit per automatic repair push, each such commit counts one repair push, not one per constituent change. A base-sync rebase preserves that trailer on the commits it moves. Count on the current head's first-parent history: skip any base-sync merge commit this Skill created (identified by the `Convergence-Base-Sync:` trailer required in Section 20.3), then stop at the first commit carrying neither `Convergence-Repair:` nor `Convergence-Base-Sync:`, and count the `Convergence-Repair:` commits before that stop. A user-pushed head after a block therefore starts a new chain at 0/3, while scheduled or automatic pushes never reset the chain. After 3 repair pushes in the current chain, mark the PR AUTO_BLOCKED instead of pushing again.

### 20.2 Every modification must make progress

Every commit MUST identify the explicit blocker it solves; otherwise do not commit.

### 20.3 Commit principles

Use minimum necessary CI/conflict repairs and upstream commit-message conventions.
Do not amend user history or squash by default. Apply the signing/DCO rules in
[history-maintenance.md, Section 13.3](references/history-maintenance.md#133-rebase-method-and-commit-processing).

Every automatic CI or review repair push MUST add exactly one new commit, and
that commit's message MUST include the trailer
`Convergence-Repair: <failed-check-or-reason>` so Section 20.1 can attribute it
across invocations; combine the minimal repair changes of that push into that
single commit. Add the trailer only to new repair commits; never rewrite
existing messages to add it. When this Skill synchronizes the base by creating a
merge commit, include the trailer `Convergence-Base-Sync: <upstream-base-sha>`
in that merge commit's message so Section 20.1 can distinguish the Skill's
base-sync merge commits from commits carrying neither trailer. Upstream commit
conventions take precedence (Section 4.3); if they forbid these trailers or
require splitting one automatic repair push across multiple commits, report
that automatic repair pushes
cannot be attributed and mark the PR AUTO_BLOCKED (human decision required)
before exceeding the chain limit.

---

## 21. Concurrency and stateless architecture

### 21.1 Concurrency model

This skill imposes no numeric cap on active PR workers. Dispatch all independent
runnable PRs in parallel, including PRs in the same repository, not only separate
repositories or read-only analysts. Respect actual host task capacity; if it is
exhausted, queue remaining tasks and immediately fill slots as workers finish.
Never introduce a fixed worker limit or a batch-wide completion barrier.
One worker owns each PR end to end. Independent workers can diagnose, prepare
patches or branch commits without using the checkout, and submit verified
commits in parallel. Use worker-private patches/indexes and immutable SHAs for
parallel preparation, never another clone or checkout. Follow project signing
and hook rules; take the slot if checkout or rebase state must be touched.

Within an invocation (including `all`), the dispatcher grants one exclusive
slot at a time for all local verification and any operation using the shared
clone checkout, index, `HEAD`, or rebase state. Release it before pushing or
checking remote CI. A worker waiting for the slot does not block unrelated
diagnosis or remote actions. True stack and shared-head dependencies
(Sections 8.3 / 9) still order their respective PR writes.

### 21.2 Agent Architecture

- **Dispatcher (main agent):** assign discovery, per-PR and reporting tasks; pass
  manifest entries and dependency receipts; schedule the exclusive slot and
  track capacity/deadline; relay the report. No technical diagnosis, writes or
  readiness decisions.
- **Discovery worker:** read-only inventory, authorization/project-rule lookup,
  canonical repository mapping and dependency/shared-head manifest.
- **PR worker:** fresh diagnosis through repair, supervised writes, verification,
  CI/review classification and reporting for exactly its assigned PR. No writing
  another PR, no global cleanup, no delegating all writes back to the dispatcher.
- **Reporting worker:** assemble worker evidence into Section 23's complete
  report without rerunning maintenance or inventing unobserved results.

Every PR assignment includes its URL/number, canonical source and fixed clone paths,
head/base repository/branch/SHA, applicable rules, write-owner designation,
dependency receipts, this skill's path and the common invocation deadline.
Each worker returns PR identity, observed final state and reason, starting/final
head and base SHAs, actions/push/CI-rerun evidence, verification commands and exit
codes, dependency receipt, retained/cleaned resource paths and exact blockers.
Errors remain local to that worker and its true dependants. A failed worker's
missing result is not success: delegate recovery/reporting using actual GitHub,
clone and supervisor facts, never let the main agent take over implementation.

### 21.3 Stateless Design

Don't create:

```text
.pr-maintainer-state.json
state.db
resume.json
```

as a necessary condition for process correctness. Each run reconstructs state
from GitHub, exact remote refs, current CI, and retained Git resources. Clone
ownership and retained Git refs establish local isolation and preserve work,
not remote readiness. `git worktree list` is for legacy cleanup only.

### 21.4 Temporary resources

Clear only the worker's own temporary patches, logs, and disposable verification
artifacts when no longer needed. Reuse the fixed clone; never delete it as a
temporary or merged-PR resource. Keep uncertain or unfinished work and report it.

### 21.5 Clone checkout, per-PR session, and repository metadata locks

The snapshot lease (Section 15) protects the remote push. Local lock scopes:

```text
Resolve $GIT_COMMON_DIR with git rev-parse --git-common-dir: the canonical
source root in legacy (worktree) mode, or the fixed sibling clone in clone mode.

Fixed clone checkout lock:
  <source-parent>/<source-name>-pr-clone.lock
  Same stable file as the extractor. Exclusive and nonblocking for each
  clone-mode session: held from before clone initialization through command
  termination and recovery. Never bypass on contention. The dispatcher slot
  serializes verification even across distinct repositories in this invocation.

PR session lock:
  $GIT_COMMON_DIR/jch-pr-convergence.pr-<number>.write.lock
  In clone mode this is the clone's $GIT_COMMON_DIR, not the source's.
  Exclusive, nonblocking, held from session startup through the last command
  and all abort/rebase/process-tree recovery in that repository.
  Duplicate PR holder → AUTO_BLOCKED (concurrent invocation) for that PR only;
  report actual holder/error, do not wait, delete the file, or disturb its work.

Repository metadata lock:
  $GIT_COMMON_DIR/jch-pr-convergence.write.lock
  Held during short root-cwd metadata commands, not explicit-SHA push or
  clone-guarded commands. Legacy worktree removal and source branch cleanup
  must use this path. Sibling contention queues within the existing deadline.
  Release after the command and owned children finish, including on failure;
  never retain across requests or model decisions.

Legacy worktrees:
  No new worktrees and no reuse for PR changes. Positive marker, detached HEAD,
  and the other Section 12 checks are required before eligible cleanup.
```

For these files, open read/write with O_CREAT, never O_EXCL or O_TRUNC. Use the
existing non-inheritable OS-lock descriptor protocol: Linux fcntl.flock; Windows
msvcrt.locking at byte 0. Reserve byte 0; the PR lock's PID/time/user@host payload
starts at byte 1. Payload age/PID and file existence are never ownership evidence.
Keep the PR lock while terminating and joining children and recovering owned
rebases. Unlock/close in finally paths only after their protected work stops.
Never delete, rename or replace stable lock files, even on normal exit.

Before switching from older worktree-based writers, ensure those supervisors
and their write children have finished. Do not overlap legacy PR writes with
the fixed-clone protocol.

These files are coordination, not persistent business state. Opening/locking
failure blocks only the affected work; an exact remote lease is not a substitute
for local mutual exclusion. A PR worker must not hold multiple PR locks or perform
another worker's shared-head write. Lock APIs:
[Windows msvcrt](https://docs.python.org/3/library/msvcrt.html#msvcrt.locking) and
[Linux fcntl](https://docs.python.org/3/library/fcntl.html#fcntl.flock).

---

## 22. Final Judgment

In the end, merge readiness cannot only look at one GitHub field, at least comprehensively:

```text
PR state
current head SHA / base SHA
mergeable / merge state
required CI
review decision
draft state
conversation blockers
branch protection
```

### 22.1 READY_FOR_UPSTREAM Determination

Usually required:

```text
state == OPEN
No merge conflict
Required CI: every required check reports success for the current head SHA
Review decision satisfied (approved, or review not required)
There is no code blocker that the current skill can continue to solve.
No branch-protection technical blocker
```

Required-check success criterion (unified with jch-upstream-pr-extractor): a required check counts as passed only when GitHub reports `success` for the current head SHA. `neutral` and `skipped` are not success for a required check. A check skipped by path filters counts as passed only when the branch's protection rules explicitly allow that outcome for that check — verify against the actual protection rules, not the check list alone. For non-required checks, GitHub's normal non-failing outcomes (`success`, `neutral`, and `skipped`) do not block readiness. When no required checks are configured, do not infer `NO_CI` if the PR generates checks; evaluate those current-head checks using the same outcome rules, with pending, running, failed, or cancelled checks still preventing readiness and handled under Section 17. `NO_CI` is reserved for a PR that generated no checks at all. That absence of checks does not add a separate convergence final state: CI imposes no gate, readiness rests on review and branch protection, and the report must state that no checks were generated.

READY_FOR_UPSTREAM only when review is already satisfied and only the maintainer's Merge click (or merge-queue turn) remains; a review-required PR maps to WAITING_UPSTREAM (22.2).

### 22.2 Review Required

For open source projects, review required should generally not be considered a skill failure. If both code and CI are complete:

```text
WAITING_UPSTREAM: review required
```

---

## 23. Final output

The default output is as concise as possible, in the format:

```text
PR convergence complete

READY_FOR_UPSTREAM
#121  rebased onto main, required CI passed
#127  fixed Linux build after upstream API change

WAITING_UPSTREAM
#130  code/CI clean; maintainer review required
#134  workflow requires maintainer approval
#147  PR needs no local change; upstream required CI is failing on main too (17.1)

AUTO_BLOCKED
#141  conflict requires API design decision

WAITING_CI
#150  current head 8ac21ef; required checks still running

CLEANED
#108  merged worktree removed
#112  merged worktree + local branch removed

CLOSED_UNMERGED
#153  closed without merge; reported only, branch and worktree retained

Summary
Open PRs: 7
Ready: 2
Waiting upstream: 3
Waiting CI: 1
Auto blocked: 1
Merged resources cleaned: 2
Closed unmerged: 1
```

In `all` / multi-repository mode, this report is grouped per repository with one global summary at the top (Section 2).

Report local format, static-check, and compile-only results separately from
GitHub CI; state that tests were not run locally.

Any AUTO_BLOCKED must explain: specific PR, specific blocker, why it cannot be safely processed automatically, and what actions are required to continue. Don't just print failed / error / unable to continue.

---

## 24. Completion

Report every selected PR's observed state and remaining blocker. Budget exhaustion
is not proof of failure or readiness: finish/discard the current atomic step safely,
preserve recoverable work and report the actual state for the next scheduled call.
Use current GitHub facts, never “CI looks fine” or speculative merge readiness.

This is a bounded NO-WAIT maintenance pass, not a CI watcher or merge agent.
