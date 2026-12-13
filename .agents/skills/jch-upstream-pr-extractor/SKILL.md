---
name: jch-upstream-pr-extractor
description: >-
  Explicitly invoked, unattended extraction of general upstream bug fixes from the current or specified private branch. Workers prepare independent PR branches in parallel in one fixed sibling clone, serialize local verification in its only checkout, submit with gh without user confirmation, and monitor each PR until its first full green.
disable-model-invocation: true
---

# Extract Upstream Bug Fixes from a Private Branch and Submit PRs

Explicit invocation only. Extract high-confidence, general upstream bugs as minimal independent PRs; protect the source worktree and stop each PR at its FIRST full green. The main agent coordinates parallel PR workers and one exclusive checkout slot. Submission authorization remains subject to upstream rules and active project instructions.

## Retrigger and polling helper

Run deployed `scripts/workflow.py` with one JSON object on stdin. It writes only the specified ledger and its stable advisory lock; it neither calls GitHub, pushes, classifies failures, nor verifies semantic review.

Before `observe` or `reserve`, set `ledger` to `<clone>/.git/jch-upstream-pr-extractor/<full-branch-name>/infra-retrigger.json`. Keep one ledger per PR branch, including when the shared checkout switches branches.

Retain the workspace and ledger across calls (Section 21). Schema: `version:1`, `attempts` object, optional `polls`. Before either action, the helper validates every entry: duplicate JSON fields (including stored check signatures), missing/unknown fields, malformed histories, invalid polling timestamps, and attempt IDs duplicated anywhere in the ledger block rather than reset history. A ledger-validation exit 2 authorizes no action; inspect the JSON error on stdout. A launcher exit 2 is separate: with no Python >= 3.11 it writes a Chinese diagnostic to stderr, leaves stdout empty, and emits no JSON.

After a current-head CI observation, send:

```json
{"action":"observe","ledger":"ABS_LEDGER","head_sha":"HEAD_SHA","checks":{"check-name":"pending"}}
```

`checks`: nonempty check names mapped to nonempty state strings; `{}` may represent no checks. Use stable, complete states, not timestamps, URLs, or logs. Missing/malformed observations are refused without ledger changes. Calls less than 60 seconds apart are refused; ten unchanged comparisons or one hour waiting returns BLOCKED. Inspect status even on exit 0. A new head starts a new observation sequence. The helper neither sleeps nor polls remotely; the host may wait while other PRs proceed. Classification, retry permission, GREEN, and NO_CI remain agent decisions under Sections 19–20.

Once an infrastructure/unrelated-flakiness diagnosis leads to considering a retrigger, MUST read [references/infra-retrigger.md](references/infra-retrigger.md) before any reservation or external attempt. It defines ordered retrigger choices and durable `reserve`; Section 19 defines the key, cap, and stop gates.

The launcher preserves stdin/stdout/stderr and child exit codes. On Windows, finite waits keep console interrupts responsive; interrupted children are terminated and reaped before exit 130. Launcher diagnostics remain Chinese; helper JSON remains English.

## 1. Goal

Find bugs still present in the latest upstream default branch, not opportunities to submit the largest number of PRs.

Shared discovery worker: source/baseline/rules → modification map → logical candidate groups. Main agent: select independent candidates → dispatch PR workers in parallel. Each PR worker: eligibility and duplicate checks → minimal fix committed on its own branch → serialized local verification → upstream resync and recheck if needed → its own submission summary → push/create with `gh` → bounded CI monitoring → first full green or explicit BLOCKED/NO_CI.

### 1.1 Main agent: decisions and scheduling only

- Delegate common discovery under Sections 3–7 to a discovery subagent. Use its evidence to select upstream-bug candidates, reject private/features/unclear groups, and combine overlapping groups into one bug scope. Selection authorizes a worker to proceed only if it proves every condition in Section 8.
- MUST use the host's task/subagent facility. Give each independent candidate one full-lifecycle PR worker. Dispatch ready candidates together, up to available host capacity; dispatch queued candidates as host capacity becomes available without waiting for a whole batch to finish. NEVER run PR A to completion before dispatching an already-ready independent PR B, or give one worker a serial queue of all PRs.
- The main agent only selects/scopes candidates, assigns work, schedules exclusive checkout access under Sections 11 and 13.4, receives status, and aggregates the final report. It MUST NOT perform candidate deep analysis, extraction, local validation, commits, pushes, PR creation, or CI diagnosis/polling itself.
- No global stage barriers: while one worker verifies locally, others may prepare branch changes, submit already-verified branches, or monitor CI. A worker's rejection, BLOCKED state, or first green does not stop independent workers.
- If the host cannot run subagents, report the missing capability as BLOCKED; do not silently fall back to main-agent execution.

### 1.2 PR worker contract

Each assignment includes the source branch/worktree and committed/uncommitted scope, upstream repository/default branch/latest fetched SHA, contribution-rule locations and relevant constraints, intended push endpoint, candidate bug and boundaries, excluded private changes, the fixed clone path, and a unique PR branch allocation or confirmed resume record. Pass the full skill and applicable references, per-PR verification and CI limits, and existing authorization; workers MUST NOT depend on unshared conversation context.

One worker owns one candidate and, if eligible, its PR end to end: prove the current upstream bug and absence of duplicates, reject an ineligible candidate without creating a branch/PR, extract and commit the minimal fix, review and validate it, synchronize, emit its own submission summary, push/create, diagnose/repair CI within the existing caps, and report the first terminal result. No hand-back to the main agent or user for intermediate execution or approval.

Keep exactly one live owner per candidate, branch, PR, and ledger; workers MUST NOT edit each other's artifacts. The checkout is shared under Section 13.4, not owned by any branch worker. Before replacing an interrupted worker, confirm the previous owner and its child processes have stopped, then resume its confirmed skill-owned artifacts under Section 11.1 rather than start a duplicate PR.

### 1.3 Unattended authorization

Explicit invocation authorizes the submissions described in Section 17.1, not a request for a proposal followed by approval. Do not ask the user to choose candidates, re-review code, confirm each PR, write or approve PR metadata/checklists, approve routine repairs, or babysit CI. Accept the user's explicit statements of personal code review or testing within their stated scope, without demanding repeated confirmation, per-PR attestations, logs, screenshots, or other new proof. The main agent MUST pass those statements and their scope to the relevant PR workers so they do not treat already-provided confirmation as missing. Workers still perform the eligibility, minimal-diff, and verification checks required here.

Resolve routine decisions and fill upstream-required information from repository rules, templates, observed evidence, existing configuration, and the user's already-provided statements. Low-confidence candidates are rejected under Section 24. Missing permissions, mandatory external approvals, unavailable capabilities, or unresolved safety/identity conflicts become explicit BLOCKED results for the affected scope; do not bypass active instructions, fabricate approval, or pause independent PRs waiting for the user. Do not start interactive login, signer/passphrase, or legal-agreement flows or ask the user to complete forms during this run. Include the concrete unmet requirement and completed stage in the final report rather than requesting intervention.

## 2. Calling method

`jch-upstream-pr-extractor [--branch <branch>]`

Only explicit user invocation is allowed. Omit `--branch` to analyze the current branch. Appended natural-language constraints filter this invocation's candidates (for example, exclude private UI or prioritize parser bugs); do not introduce additional fixed parameters.

## 3. Source branch rules

### 3.1 `--branch` not specified

Analyze the current worktree/current branch: committed changes relative to upstream, staged changes, unstaged changes, and untracked files with actual code meaning. NEVER omit meaningful changes merely because they are uncommitted.

### 3.2 Specify `--branch`

Probe `git --version` before source discovery. Git >= 2.7:

```bash
git worktree list --porcelain
```

Git < 2.7: NEVER run that command; after probing and before discovery, read [legacy-git.md Section 3.2](references/legacy-git.md#32-specify---branch-older-git-workspace-discovery).

A corresponding worktree exists? Include its committed, staged, unstaged, and relevant untracked changes. Otherwise analyze only the branch's committed state. NEVER switch the agent's current worktree to analyze the requested branch.

The source worktree is read-only throughout: NEVER modify, reset, checkout, stash, commit, or clean it.

## 4. Determine upstream

Identify upstream repository (baseline and PR target), its default branch, source repository, and intended push remote (own fork by default, Section 17). Prefer existing `upstream`/`origin` information without assuming their identities.

For a GitHub fork:

```bash
gh repo view --json parent,defaultBranchRef
gh repo view <upstream-owner>/<upstream-repo> --json defaultBranchRef
```

The first command's `defaultBranchRef` belongs to the current repository, not necessarily upstream. Use `parent` to identify upstream and query its branch separately; `git remote show <upstream-remote>`'s `HEAD branch` can also confirm it.

Only GitHub upstreams are supported. Another platform → stop before workspace creation; report `unsupported upstream platform` and the located remote URL. Unresolved identity/default-branch conflicts among remote URL, fork relationship, or tracking data → stop, state missing information, NEVER guess.

Fetch and analyze the latest upstream/default-branch, NEVER an expired local upstream ref.

### 4.1 Git capability prerequisites

Before Section 3.2 discovery and before writes, probe `git --version`:

| Capability | Minimum Git |
|---|---|
| `git worktree list --porcelain` | 2.7 |
| `git push --force-with-lease=<ref>:<sha>` | 1.8.5 |

All supported Git versions use the same standalone PR clone in Section 11. `git worktree list --porcelain` is only for finding an existing **source** worktree. For Git < 2.7, read [legacy-git.md](references/legacy-git.md) after the probe and before older-Git source discovery or synchronization/push.

Git < 1.8.5: fast-forward pushes only; NEVER rewrite a published PR branch or use unpinned force. Follow the reference's history-preserving branches. Run every Git command with the workspace as cwd, NEVER `git -C`. The ledger helper itself needs no Git command.

## 5. Read upstream rules

Before code analysis, read actual contribution rules: `CONTRIBUTING.md`, README contribution sections, `.github/PULL_REQUEST_TEMPLATE*`, `.github/ISSUE_TEMPLATE*`, development/test documentation, format/lint/commit rules, CLA/DCO/signing requirements. Rules take precedence over empirical judgment.

Agent instruction files such as AGENTS.md/CLAUDE.md are not contribution-rule inventory inputs. Host-loaded active project instructions retain their host-defined force and precedence; this skill neither overrides them nor expands authorization.

Sample representative recent merged PRs and merged/open PRs related to candidate modules, usually 5–10 rather than the whole history. Check accepted granularity, title/body style, test expectations, bugfix scope, issue requirements, and accepted change types.

## 6. Analysis strategy for large-scale modifications

MUST use a metadata-first funnel; NEVER initially read the full diff:

```bash
git diff --name-status --find-renames <base>...<source>
git diff --numstat <base>...<source>
git log --oneline <base>..<source>
git status --short
```

Map paths, add/modify/delete/rename, added/deleted line counts, commit/module distribution, and staged/unstaged state. Cluster by actual logic: module, symbol/call relationship, shared commit/behavior, bug plus tests, configuration plus implementation. A logical group may span files; one file may require hunk-level splitting.

## 7. First round of quick filtering

Use low-cost judgments to reject fork/product/private features, branding, private UI/providers, local paths/environment or machine adaptations, personal workflows, debug changes, temporary workarounds, changes supporting private features, extensive unrelated refactors, pure formatting/beautification, feature requests, performance tweaks without bug evidence, and changes serving only the fork architecture. Good code quality does not make these upstream bug fixes.

## 8. Bug candidate conditions

Advance only when ALL six conditions hold:

1. The bug exists in the latest upstream/default-branch, not merely the original fork point. Explain current upstream behavior, why wrong, and triggering conditions.
2. Normal upstream users can be affected; private environment/features/configuration or unsupported usage alone do not qualify.
3. The fix stands independently of private frameworks, unsubmitted APIs, other fork changes, private data structures, and private configuration formats.
4. Establish the causal chain: upstream bug → cause → source modification → why it fixes the bug. A diff alone is not proof.
5. No equivalent fix exists in latest upstream code, open PRs, or recently merged PRs; consult related issues when necessary. NEVER create a duplicate PR.
6. The PR can stay small. Reject candidates requiring extensive private architecture rather than upstreaming that implementation.

## 9. In-depth analysis is only for candidate groups

Only remaining candidates justify full diffs, current upstream implementation, related call chains/types/interfaces, and necessary tests. NEVER deeply analyze hundreds of already-excluded files.

## 10. PR splitting principle

One specific bug per PR, bounded by the issue rather than file or source commit. Keep the minimum necessary diff, independently understandable/reviewable, without private code, irrelevant refactors/formatting, or dependencies on unmerged PRs. NEVER split merely to inflate PR counts.

## 11. Use one fixed sibling clone

Resolve the source repository's main checkout, not a linked source worktree or the current directory. The only PR workspace is `<repo-parent>/<repo-name>-pr-clone`. NEVER create or use an additional clone, worktree, or checkout for a PR, including for extraction, verification, or recovery.

Before dispatching PR workers, take an exclusive OS file lock (Linux `fcntl.flock`, Windows `msvcrt.locking` at byte 0) on the stable sibling file `<repo-name>-pr-clone.lock`, shared with the convergence skill; hold it until every worker and child process has stopped. Do not delete the lock file. If another invocation holds it, exclusivity cannot be established, or a previous worker may still be active, report BLOCKED without touching the clone. Within the invocation, serialize clone initialization; only the first eligible worker needing the clone creates it, and only if the fixed path does not exist:

```bash
git clone --no-hardlinks --no-checkout <verified-upstream-fetch-url> <fixed-clone-path>
```

Record clone ownership in `.git/jch-upstream-pr-extractor/clone.json` inside the clone, shared with the convergence skill: `{"source":"ABS_CANONICAL_SOURCE","upstream_url":"VERIFIED_FETCH_URL"}`. Use the credential-free upstream fetch URL. On reuse, verify the marker and the clone's origin fetch endpoint before writing. If the fixed path is occupied by an unconfirmed clone, symlink, or unrelated directory, leave it untouched and report BLOCKED; NEVER choose a different path. Do not assume the clone's `origin` is the authorized push endpoint.

Each PR gets its own `upstream-pr/<short-bug-slug>` branch based on a fetched upstream default-branch SHA; do not configure it to track upstream. Keep branch ownership, resume evidence, endpoint/tip record, and ledger under `.git/jch-upstream-pr-extractor/<full-branch-name>/`. Branch preparation may run in parallel using immutable base SHAs and worker-private patches or Git indexes without checking out branches. Update only the worker's own branch ref and only when it is not checked out for another operation. If an operation needs the checkout or touches shared `HEAD`, the index, or checkout-wide Git operation state, use the exclusive slot in Section 13.4. Always honor upstream signing, hooks, and commit rules.

### 11.1 Reuse when calling again

After BLOCKED, gh/network failure, or interruption, inspect the fixed clone's existing `upstream-pr/*` branches and per-branch records. Resume the confirmed unfinished stage without deleting or reconstructing artifacts. If unfinished work exists only in a former PR workspace, leave it untouched and report the affected candidate BLOCKED rather than start a duplicate.

### 11.2 Naming conflict

If a branch name cannot be reused with confirmed ownership, leave it untouched and increment a short numeric suffix, such as `upstream-pr/fix-parser-eof-2`, until free. The clone path never changes.

## 12. Extract modifications

From the candidate branch's latest upstream base, extract only the confirmed bug's required changes through precise patches/hunks, a clean cherry-pick, or manual reimplementation. Use Section 11's parallel preparation rules and take the checkout slot for checkout-dependent operations. NEVER cherry-pick mixed commits carrying private UI, refactors, or unrelated features. Adapt to current upstream architecture using its smallest suitable fix rather than faithfully copying the fork.

## 13. Local verification strategy

Local verification is limited to formatting, static checks, and compile-only commands. Keep checks and compilation scoped to the affected code. NEVER run tests locally, including unit, smoke, integration, and end-to-end tests, or use runtime reproductions or benchmarks as verification. Skip any combined command or hook that runs tests unless it has a supported test-free mode; if upstream requires that exact local execution, report BLOCKED rather than bypass the requirement. This does not change remote GitHub CI monitoring.

### 13.4 Exclusive checkout and serial local verification

The main agent grants the single checkout/verification slot to one ready worker at a time, including for CI repairs. ALL local verification commands and final diff reviews, even ones that do not use the checkout, run within this slot; verification and its child processes must finish before release. Parallel eligibility analysis and branch preparation that do not mutate the checkout do not need the slot.

When a checkout is needed, confirm it can switch without overwriting local state and verify that it contains the exact PR branch tip being checked. Do not reset, clean, stash, or overwrite another branch's work. If interruption leaves dirty or in-progress state, only the confirmed owner may resume it under the slot; if safe reuse cannot be established, report checkout-dependent work BLOCKED rather than create another workspace.

Release the slot once the checkout is safe to hand off and local operations are done. Do not hold it for PR submission, network waits, or remote CI polling. Commit any formatting changes and record verification evidence against the resulting exact SHA. If resync or repair changes the branch, reacquire the slot for renewed checks. Never submit a different tip based on stale verification.

## 14. Final review before submission

Review each final diff against upstream: only the target fix; no private features, temporary/generated files, debug output, credentials, irrelevant dependency updates, extraneous formatting, or unnecessary files. Narrow further whenever possible.

## 15. Synchronize upstream before submission

Before push, explicitly fetch the identified upstream remote:

```bash
git fetch <upstream-remote>
```

A bare fetch may target the fork. Resolve the fetched upstream default branch to an immutable SHA; do not rely on shared `FETCH_HEAD`. This upstream fetch does not refresh fork push-side refs; Section 17.5's actual-endpoint query, not `<push-remote>/<branch>`, determines the PR branch's remote state.

New upstream commits irrelevant to this PR → no action, NEVER mechanically rebase. Conflicts, changed fix logic, an obsolete fix, or substantial CI-baseline changes → synchronize and repeat lightweight checks.

Git >= 1.8.5, or never-pushed branch:

```bash
# In the exclusive checkout slot (Section 13.4), with the PR branch checked out:
git rebase <latest-upstream-default-branch-sha>
```

Git < 1.8.5 published branch → read [legacy-git.md Section 15](references/legacy-git.md#15-synchronize-upstream-before-submission-git--185) after probing and before synchronization/push; preserve history.

Published rewritten branches on Git >= 1.8.5 use only Section 17.5's explicit pinned lease. NEVER `git push --force` or bare `git push --force-with-lease`.

Default: no merge of upstream. Exceptions: upstream explicitly requires it, or the older-Git published-history fallback needs it and contribution rules allow it.

## 16. Commit

Follow upstream commit/signing/Signed-off-by/DCO rules automatically, using the existing valid Git identity and configured signer. Apply required commit formatting and sign-off without asking the user to draft text or reconfirm submission. Do not invent an identity or certification, weaken signing requirements, or change account/global Git configuration to bypass a prompt. Unavailable identity, signing credentials, or a legally required attestation not covered by existing authorization → BLOCKED for that PR, without interactive setup. Clearly describe the bug; use one or more reasonable, reviewable commits without private-development noise, meaningless source-history replication, or unrelated fork background.

## 17. Create PR using gh

### 17.1 Per-PR submission summary

Before its first push, each PR worker outputs its own submission summary: title, one-sentence bug, branch/file list/commit, and lightweight local results. This is a non-interactive status report, not an approval request; retain it for the final aggregate report. NEVER wait for an ALL-PR plan, another worker's summary, or a main-agent acknowledgment before proceeding.

Invocation authorizes this call's submissions/creations: after emitting its summary, the worker pushes/creates directly without per-PR confirmation or interruption, subject to upstream rules and active project approval boundaries. NEVER push/create without that PR's summary.

### 17.2 Push target rules

- Default: push only to own fork (usually `origin`); create the cross-repository PR using `gh pr create --repo <upstream> --head <user>:<branch>`.
- Direct upstream branch pushes require both confirmed push permission and repository convention accepting same-repository branch PRs. NEVER try upstream push to discover permission.
- Resolve the push endpoint, not merely the fetch endpoint: `remote.<name>.pushurl` overrides `remote.<name>.url`. Include applicable Git URL rewrites. Multiple push URLs, or multiple URLs without pushurl, require identifying the single authorized PR-repository endpoint; unresolved ambiguity follows Section 4.
- Before the first push, bind that actual push URL to the branch's lease record. Re-resolve before EVERY push and confirm unchanged. Every tip query, object fetch, resume re-derivation, and push MUST use that same verified URL.
- NEVER push by remote name: it may write to multiple URLs. NEVER query push-side state by bare remote name: `ls-remote <remote>`/`fetch <remote>` consult the fetch URL.

### 17.3 gh with network failure

Unauthenticated/insufficient gh authority, unreachable network, or GitHub API rate limit → immediately stop affected submission/monitoring, retain local work, and report BLOCKED with reason and completed stage. NEVER interval-free retries. A later explicit invocation resumes confirmed skill-owned artifacts under Section 11.1.

### 17.4 Automatic PR metadata and non-interactive creation

The PR worker completes the upstream-required submission information itself:

- Select the applicable bug-fix PR template from the actual upstream rules/templates; when several apply, choose the closest supported bug-fix template without asking the user. Follow required title prefixes, language, section order, and formatting.
- Fill the title and every applicable body section with the actual problem, trigger/reproduction, root cause, minimal fix, relevant impact/risks, and observed verification. Link only verified relevant issues/PRs. State that tests were not run locally and report any observed remote CI results separately. Do not exaggerate coverage.
- Evaluate checklist items individually from evidence. Check only statements actually satisfied, including the user's explicit review statement within its stated scope. Mark optional/non-applicable items accurately where the template permits; leave unperformed checks unchecked with a reason. NEVER check every box mechanically, invent issue numbers or approvals, or convert review of source code into an unsupported attestation about a different patch.
- When upstream requests a short author-provided statement and permits assisted drafting, accept the user's explicit confirmation of personal testing for the covered extraction scope and directly fill: "I have tested this in my own environment and confirmed that the issue exists." That confirmation is sufficient for this author statement across the candidates it covers; do not ask again, require separate confirmation for each PR, or request additional proof of the user's testing. Keep this user-provided attestation distinct from the worker's own observed verification results. If upstream explicitly requires unaided personal writing or prohibits assisted drafting, do not use this canned sentence to bypass that requirement.
- Honor required attribution, AI-use disclosure, DCO/CLA, and contribution-policy statements truthfully. Do not claim no AI involvement, completed legal agreements, ownership, or maintainer approval without evidence. A user's prior code review does not waive those upstream requirements.
- Do not ask the user to supply title/body/checklist text or select a template. A genuinely mandatory field, prerequisite issue, certification, or approval that cannot be satisfied from available evidence/authorization makes only that candidate BLOCKED; report the exact requirement, not a placeholder submission or an interactive questionnaire. Optional missing information alone is not a blocker.

Write the completed body to a worker-owned temporary file outside tracked files. Create the PR non-interactively, supplying the resolved upstream repository, base branch, head selector, completed title, and body file explicitly:

```bash
gh pr create --repo <upstream> --base <upstream-default-branch> --head <resolved-head> --title "<completed-title>" --body-file <absolute-body-file>
```

Use Section 17.2's verified fork/head identity, or its explicitly permitted same-repository branch. Do not use browser/editor submission flows, interactive metadata prompts, or request a final user approval. After creation, inspect the returned PR's actual base/head and published title/body against the completed metadata; correct worker-owned metadata errors automatically within the authorized scope. Retain the PR URL and observed result for the final report.

### 17.5 Force-push lease record

Each branch records its verified actual push URL and expected remote SHA: the commit known to be held by that endpoint's branch. Record the accepted SHA after the first and EVERY subsequent successful push.

Every push uses the explicit actual URL and `refs/heads/<branch>:refs/heads/<branch>` refspec, never shared `HEAD`. Confirm the named local branch still points to the verified SHA (except an authorized empty retrigger commit that preserves the verified tree). For a force push on Git >= 1.8.5:

```bash
git push --force-with-lease=refs/heads/<branch>:<expected-sha> <actual-push-url> refs/heads/<branch>:refs/heads/<branch>
```

NEVER use an unpinned lease. A fetch may advance a tracking ref to unincorporated foreign commits, making an implicit lease accept their replacement; a stale expectation normally rejects a changed tip. The pinned reviewed SHA also rejects commits arriving between inspection and push.

Query the recorded actual endpoint, never a bare remote or possibly stale/missing local tracking ref:

```bash
git ls-remote <actual-push-url> refs/heads/<branch>
git fetch <actual-push-url> refs/heads/<branch>
```

Use the explicit fetch when objects are needed. After any fetch, a queried remote tip differing from the record means do not push: inspect ancestry and `git log --oneline <expected-sha>..<queried-tip>`. Incorporate commits not from your own pushes first (rebase onto queried tip on Git >= 1.8.5; older Git follows history preservation, merging only if rules allow). Repeat lightweight checks, then update the record and push.

Resuming without a usable record → re-derive before any force push: query actual endpoint; verify queried tip is ancestor of local tip, then record/pin it, or treat it as advanced and incorporate foreign commits as above.

Git < 1.8.5 retains endpoint/tip records but permits NO force push. Read [legacy-git.md Section 17.5](references/legacy-git.md#175-force-push-lease-record-git--185) after probing and before older-Git pushes.

## 18. CI monitoring after PR creation

Creation alone is not completion. The owning PR worker monitors current-head GitHub CI until this PR's FIRST full green, then stops immediately; this is not long-term PR maintenance or a main-agent monitoring task.

## 19. CI state machine

States: `WAITING`, `RUNNING`, `FAILED`, `GREEN`, `BLOCKED`, `NO_CI`. Query checks for the CURRENT PR HEAD, for example:

```bash
gh pr checks <PR-number> --repo <upstream>
```

### WAITING / RUNNING

Queued/pending/running → the owning worker waits and polls its PR no more frequently than every 60 seconds. Use one bounded loop per PR, never duplicate/unlimited watchers or a main-agent batch loop. CI waiting must not hold the checkout slot or prevent other workers from progressing. Ten consecutive unchanged check comparisons or cumulative waiting exceeding 60 minutes → BLOCKED; report suspected stuck CI/long queue. Send observations through that PR's helper/ledger and obey its status/limits too.

### FAILED

Read failed checks and necessary logs; attribute before acting.

#### PR own code problem

Diagnose against the PR's own branch/head → minimal repair and commit → permitted local verification of the repaired tip in the exclusive slot (Section 13; no local tests) → release the slot before pushing with Section 17.5 protections → monitor new head. At most 3 cumulative self-healing re-pushes per PR; still FAILED after the third → BLOCKED, stop automatic repair, report remaining issues.

#### CI infrastructure or flaky issues

Confirmed runner/network failure, service outage, or unrelated flaky test → MUST read [infra-retrigger.md Section 19](references/infra-retrigger.md#19-ci-state-machine) before any reservation/external attempt. Follow its ordered choices, ledger bookkeeping, and durable `reserve` protocol. NEVER change business code for unrelated failures.

Per-PR cross-call key:

```text
<tree SHA of failing PR head> + <sorted failing check names> +
<error fingerprint: failed job/step and normalized first error line>
```

Use tree SHA, not commit SHA: empty commits preserve the key; code changes change it. Same key already has 3 entries → no further retrigger; BLOCKED, report fingerprint, attempts, and persistence. New code/check/error creates a new key/count. These retries do not count toward code self-healing's 3 re-pushes; their independent durable cap prevents empty-commit/PR-churn loops across calls.

#### Unhandled external failure

Missing GitHub permission/required secrets, broken upstream CI, unavailable services, maintainer-only action, fork workflow awaiting approval, or CLA/DCO this skill cannot complete → BLOCKED, no endless loop.

### NO_CI

Only if the repository has no CI configured AND no checks are reported for this PR head. No REQUIRED checks alone is insufficient: any generated checks, even non-required, use Section 20. Workflow awaiting maintainer approval → BLOCKED, never NO_CI.

## 20. Definition of GREEN

For the CURRENT PR HEAD, all required checks must succeed and no check may remain pending/running/failed/cancelled. Required checks count only as GitHub `success`; `neutral`/`skipped` are not success. A path-filter-skipped check counts as passed only when actual branch-protection rules explicitly allow that outcome; verify those rules, not only the check list.

If no checks are explicitly required, evaluate normally generated PR checks instead. Non-required `success`, `neutral`, and `skipped` are non-failing. NEVER call this NO_CI merely because branch protection requires none.

True NO_CI (Section 19) imposes no CI gate: first-green readiness rests on review and branch protection; report that no checks were generated. NEVER wait indefinitely for nonexistent green checks.

## 21. Stop immediately after the first full green

FIRST GREEN ends work on that PR: no further upstream/review monitoring, proactive rebase, waiting for merge/maintainer response, or branch/clone deletion. Retain the branch and its ledger in the fixed clone; the checkout may switch to another PR branch.

## 22. Multiple PR completion conditions

Stop each GREEN PR independently; continue others and dispatch any queued independent candidates as capacity becomes available. Overall completion requires a terminal report from every selected candidate: rejected before submission, or its created PR GREEN/BLOCKED/NO_CI under the rules above; a blocked pre-submission candidate must report its reason and completed stage too. One green PR NEVER ends pending PRs' work. A missing worker report is not completion: recover the stopped worker's confirmed artifacts under Section 1.2 or report a concrete execution blocker.

## 23. Inadmissible conduct

The source stays untouched; submissions remain branch-isolated, summary-first per PR, endpoint-bound, and minimal. NEVER bypass eligibility, duplicate checks, the single checkout/verification slot, per-PR verification limits, pinned leases, or first-green termination. NEVER serialize entire independent PR lifecycles, impose an all-PR summary/approval barrier, or repeatedly request review/confirmation from the user.

## 24. When judgment is uncertain

Cannot clearly prove a current upstream bug? Do not create a PR. Prefer rejecting a low-confidence candidate over submitting private-fork behavior, disputed requirements, or unclear upstream value.

## 25. Final output

Each PR worker returns its own evidence; the main agent consolidates discovery counts, rejections/blockers, and worker results without redoing their execution. Report concisely:

```text
Source branch:
Upstream base:
Changed files:
Logical groups:
Confirmed upstream bugs:
PRs created:
Rejected/private groups:
```

For each PR:

```text
PR:
Bug:
Branch:
Workspace:
Files:
Commit:
PR URL:
Local validation:
GitHub CI: GREEN / BLOCKED (reason and completed stage) / NO_CI (no checks generated)
```

Retain each worker's pre-submission summary, state that no tests were run locally, and give brief reasons for unsubmitted candidates. NEVER produce lengthy file-by-file reports for hundreds of rejected files or turn the final report into a request for routine approval.
