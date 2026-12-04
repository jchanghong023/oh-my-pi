# CI infrastructure or flaky retrigger branch

Applicable only once a CI failure has been diagnosed as infrastructure or unrelated flakiness under [SKILL.md Section 19](../SKILL.md#19-ci-state-machine) and a retrigger is being considered. Read this reference before any reservation or external retrigger attempt. Ordinary CI observation and polling use the helper protocol in [SKILL.md](../SKILL.md#retrigger-and-polling-helper) without requiring this reference. Failure classification, the failure key and three-attempt cap, stop gates, and completion rules remain authoritative in SKILL.md.

## Retrigger and polling helper: reserve action

Use the deployed `scripts/workflow.py` and its common ledger validation and launcher rules described in [SKILL.md](../SKILL.md#retrigger-and-polling-helper).

Before each authorized infrastructure retrigger, send:
`{"action":"reserve","ledger":"ABS_LEDGER","tree_sha":"TREE_SHA","checks":["check-name"],"error_fingerprint":"job/step: normalized first error","attempt_id":"UNIQUE_ATTEMPT_ID"}`.
The helper canonicalizes check order, serializes the read/modify/write, and
durably reserves before returning RESERVED. Only then perform one external
attempt. A reservation is consumed even if interrupted before the external
operation; never refund an uncertain attempt. Reusing an attempt ID is refused.
Use the tree SHA,
not the commit SHA, so an empty retrigger commit cannot reset the cap in [SKILL.md Section 19](../SKILL.md#ci-infrastructure-or-flaky-issues).

## 19. CI state machine

### FAILED

#### CI infrastructure or flaky issues

Retrigger in the following order:

1. When you have the corresponding permissions on the repository:

   ```bash
   gh run rerun <run-id> --repo <upstream>
   ```

2. When there is no rerun permission (a common situation for external fork contributors), append an empty commit on the PR branch and push to retrigger checks (a fast-forward push; if it must be forced, [SKILL.md Section 17.5](../SKILL.md#175-force-push-lease-record) applies), or close/reopen PR. If the empty commit needs the checkout, take the [exclusive slot](../SKILL.md#134-exclusive-checkout-and-serial-local-verification) and release it before pushing.

3. Mark BLOCKED when neither is possible.

Infra-retrigger ledger (per PR); use the authoritative location in the
[SKILL.md common helper](../SKILL.md#retrigger-and-polling-helper):

```text
A missing file means zero prior entries; a file that exists but cannot be
read means do not retrigger: mark BLOCKED and report the unreadable ledger.

Bookkeeping: append one entry under its key immediately BEFORE each infra
retrigger attempt; `gh run rerun`, empty commit, and close/reopen all count
identically.
```

Keep the per-branch ledger across checkout switches under [SKILL.md Section 21](../SKILL.md#21-stop-immediately-after-the-first-full-green). Apply the failure key and cap in [SKILL.md Section 19](../SKILL.md#ci-infrastructure-or-flaky-issues) before reserving an attempt.
