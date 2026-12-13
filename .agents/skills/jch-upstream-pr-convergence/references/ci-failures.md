# Failed-current-head CI maintenance

Applicability: when existing check conclusions for the current PR head SHA show a failure, read this reference before diagnosing failed jobs, attributing the failure, repairing CI/code, or rerunning failed CI under Section 17. These are the authoritative conditional failure-handling details. Current-head-only observation, no waiting/polling, cumulative repair-push limits, quality/security restrictions, CI permissions, and authorization remain in [Section 17](../SKILL.md#17-ci-maintenance) and the other body controls.

### 17.1 Attribution first

MUST attribute the actual current-head failure before deciding whether this PR needs repair:

```text
PR_CODE_FAILURE        compile / unit test / lint / format / type check /
The integration test failed and belongs to the PR itself → can be automatically repaired

PR_WORKFLOW_FAILURE PR modified the workflow and the failure was indeed caused by the PR
→ Fixed within the original scope of the PR

UPSTREAM_FAILURE The same failure also occurs in the latest upstream base
→ Do not fix unrelated upstream failures within the current PR
→ WAITING_UPSTREAM when the PR itself needs no local change and the sole blocker is upstream's own broken CI
→ AUTO_BLOCKED only when a local decision or action on the PR is required

INFRA_FAILURE runner failure / network error / registry timeout / download failure /
The service is temporarily unavailable → can be rerun when there is sufficient transient evidence

FLAKY_TEST Consider flaky only if there is clear evidence
→ may be rerun under Section 17.7's acknowledged-flaky rule and attempt limit; never rerun repeatedly until green

SECRET_OR_PERMISSION fork PR has no secret / workflow etc. maintainer approval /
Insufficient token permissions/external CI does not allow contributor rerun
→ Cannot be bypassed by modifying the security policy → WAITING_UPSTREAM

CLA_OR_POLICY CLA / DCO / license check / manual approval / organizational policy
→ WAITING_UPSTREAM when automatic processing cannot be done safely
```

### 17.2 Upstream own CI is damaged

For a suspected unrelated failure, inspect the latest upstream base's same workflow
and current result when available. Matching upstream failure → report
UPSTREAM_CI_BROKEN; do not add an unrelated upstream repair to this PR.

### 17.3 Log and current head SHA

When diagnosing, read the failed job, failed step, and actual error first; avoid guessing the cause based on the workflow name, job name, and red cross.

Current-head observation rules remain in [Section 17.3](../SKILL.md#173-log-and-current-head-sha).

### 17.4 Fix Loop

Confirmed in-scope PR failure → minimal repair → serialized formatting, static
checks, and compile-only verification as applicable under [Section 16](../SKILL.md#16-local-verification-strategy)
→ commit/push the verified result → read only already available new-head conclusions.
Do not execute tests locally.
Pending → WAITING_CI and end this PR's pass. Concluded new failure → reattribute,
subject to [Section 17.5](../SKILL.md#175-no-waiting-for-ci-and-re-push-limit)'s
cumulative repair-push limit and Section 20's no-progress comparison.

### 17.7 rerun discipline

Pure rerun only works with:

```text
Obvious transient infrastructure error
Explicitly flaky and the project has acknowledged it
GitHub runner failure
External service fails momentarily
```

Do not rerun the same head SHA + job + error signature repeatedly. Whether it has been rerun is based on the number of attempts run on the GitHub side (no local status, attempt > 1 means no more rerun). Usually the same error still occurs after a pure rerun, and it should be re-attributed or entered into a blocker.
