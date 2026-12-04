# History maintenance

Applicability: when an implicit stack is unambiguous under [Section 9.2](../SKILL.md#92-implicit-stacked-pr), read this reference before maintaining A or recording the parent/child pre-rewrite baseline, and before migrating B's unique commits. Also read before any rebase selected under [Section 13.2](../SKILL.md#132-when-to-rebase), before recording the pre-rebase semantic baseline and starting the rewrite, not only after conflicts occur. Section 9.2 below applies to implicit-stack migration; Section 13.3 applies to rebase/commit processing; Section 14.2 applies to every rebase or stacked-child migration; Sections 14.1 and 14.3 apply when resolving conflicts. These are the authoritative conditional history details; authorization, dependency ambiguity guards, snapshot rules, rebase decisions, push security, and the write-window/lock protocol remain in SKILL.md.

### 9.2 Implicit stacked PR

Record A's original head as `OLD_PARENT_HEAD` before maintaining A. After A has been rewritten and pushed, record `NEW_PARENT_HEAD` and transplant only B's unique commits in the fixed clone under the exclusive checkout slot. For an ordinary linear child currently at B's original head:

```bash
git rebase --onto NEW_PARENT_HEAD OLD_PARENT_HEAD
```

Do not use the ordinary `git rebase NEW_PARENT_HEAD` for this migration: if A's patches changed during maintenance, it can replay A's old commits on top of the updated A, creating unnecessary conflicts or undoing A's adaptation. Preserve merge topology when required by [Section 13.3](#133-rebase-method-and-commit-processing), and verify the child's range as `OLD_PARENT_HEAD..OLD_HEAD` versus `NEW_PARENT_HEAD..NEW_HEAD`.

### 13.3 rebase method and commit processing

- When non-stacked commit history is ordinary linear history: `git rebase <latest-base>`; stacked children use the explicit unique-commit boundary in [Section 9](../SKILL.md#9-dependencies-and-execution-order);
- When the PR commit range contains a merge commit: prioritize preserving the topology (for example, `--rebase-merges`), and do not flatten the merge history unconditionally for convenience;
- By default, there is no automatic squash, no autosquash, and no rewriting of commit messages, unless explicitly required by upstream CONTRIBUTING or maintainer. The responsibility of this skill is to maintain PR, not to redesign commit history;
- signed commit: Before starting rebase, check whether signature is required, whether the existing commit is signed, and whether the current environment has signing capabilities. When the project is forced to sign and automatic rebase will invalidate the signature and cannot be re-signed correctly, do not rebase, mark AUTO_BLOCKED (requires manual decision-making), and do not quietly turn Verified into a commit that does not meet the project requirements;
- DCO: When upstream requires Signed-off-by, the newly created commit must comply (for example, `git commit -s`); the author information and sign-off of existing commits must not be tampered with at will.

## 14. Conflict resolution

### 14.1 Principles

Resolve conflicts only after understanding both upstream changes and the PR's
original intent; NEVER default to ours/theirs.
Verify the combined behavior preserves the PR's functionality, does not roll back
new upstream behavior or resurrect upstream-deleted code, and does not expand scope.

### 14.2 Semantic verification and range-diff

Before rebase:

```text
OLD_BASE = merge-base(old-head, latest-base)
OLD_HEAD = original PR head
```

After rebase:

```text
NEW_BASE = latest upstream base
NEW_HEAD = rebased PR head
```

examine:

```bash
git range-diff OLD_BASE..OLD_HEAD NEW_BASE..NEW_HEAD
```

For a stacked-child migration, use `OLD_BASE = OLD_PARENT_HEAD` and `NEW_BASE = NEW_PARENT_HEAD` from [Section 9](../SKILL.md#9-dependencies-and-execution-order), so the comparison covers only the child's unique commits.

Focus on checking which patches have actual semantic changes. If the change cannot be accounted for by conflict resolution and upstream API adaptation alone: stop pushing and recheck.

### 14.3 High-Risk Conflict Categories

The following conflicts cannot be resolved with simple ours/theirs:

```text
database migration/schema
public API / ABI
generated code
lockfile
binary file
submodule
Security related logic
complex workflow
Large reconstruction area
```

- generated files: solve the source first, and then re-run the generator instead of manually spelling the generated output;
- lockfile (Cargo.lock, package lock, dependency lockfile): first merge the dependency declaration correctly, and then regenerate the lockfile through official tools. Do not merge hash/version manually.
