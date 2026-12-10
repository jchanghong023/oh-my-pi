---
name: openspec-bulk-archive-change
description: Archive multiple OpenSpec changes at once. Use for plural archive requests, including "openspec bulk-archive", "opsx bulk-archive", or archiving all active changes.
allowed-tools: openspec read write edit grep find
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Archive multiple completed changes in a single operation.

This skill allows you to batch-archive changes, handling spec conflicts intelligently by checking the codebase to determine what's actually implemented.

**Project check:** Call `openspec` with `{"action":"context"}`. Use its `root.path`: the nearest ancestor project directory containing `openspec/`, not `openspec/` itself or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, stop and report the diagnostic before writing; NEVER fall back to another root.

With no local root:

- **Auto-selected**: you chose this workflow yourself, without the user naming OpenSpec, naming this skill, or invoking this skill by name. Stop using OpenSpec and answer the request normally, as you would in a project without OpenSpec. Do not ask them to set anything up and do not mention OpenSpec setup.
- **Explicit OpenSpec request**: stop before writing and offer to initialize the project or continue without OpenSpec. Call `openspec` with `{"action":"init"}` only when the user asks to initialize; a bulk archive request does not select initialization.

In both branches, NEVER create `openspec/` or planning materials implicitly, by hand, or through another command. After authorized initialization, rerun the project check before continuing.

`<capability-path>` is the spec directory relative to `specs/` (for example, `user-auth` or `identity/user-auth`). Preserve the full path from each delta spec when resolving its main spec.

**Input:** One or more change names, all active changes, or an unspecified selection.

**Steps**

1. **Get active changes**

   Call `openspec` with `{"action":"list","kind":"changes"}`. Stop and report a failed lookup.

   If no active changes exist, inform user and stop.

2. **Resolve the selection and load archive instructions**

   Honor the user's selection, including all active changes. If it is unspecified or ambiguous, ask the user to choose one or more from the active list. Show each name and task status, and offer "All changes". NEVER ask the user to reconfirm a resolved selection.

   Call `openspec` once with `{"action":"instructions","artifact":"archive","change":"<selected-change>"}` using any selected change. If the lookup fails, continue without context, guidance, or lifecycle actions.

   Apply relevant project facts, conventions, and constraints from `context` across the batch. Consider each `operationGuidance` entry and follow it only if compatible with this workflow. Report conflicting context and explain rejected guidance. Neither can override explicit user choices, resolved paths, diagnostics, or workflow steps. NEVER copy their text into artifacts or summaries.

   Use lifecycle actions only from this result. If `lifecycleError` is present, report its `issues` and `fix` and stop the batch before any edit or move. If `lifecycle` is present, use its `before`, `completed`, and `handling` fields for each change. A choice about a configured lifecycle action is not approval to archive.

3. **Batch validation - gather status for all selected changes**

   Use the `changes` array from step 1 for task progress. Require exactly one matching entry for each selected name, with nonnegative integer `totalTasks` and `completedTasks` and `completedTasks <= totalTasks`. If any entry or count is unavailable or invalid, report the problem and stop before syncing or moving the batch.

   For each selected change, collect:

   a. **Artifact status** — Call `openspec` with `{"action":"status","change":"<name>"}`. Stop on lookup failure before any edit or move. Use `schemaName`, `artifacts`, `planningHome`, `changeRoot`, `artifactPaths`, and `actionContext`. Status `done` or `skipped` satisfies the artifact requirement; report other states as warnings.

   b. **Task completion** — Use the schema-aware counts, not artifact status or a guessed `tasks.md`. Report `totalTasks - completedTasks` if positive; zero total tasks means "No tasks". Incomplete tasks are warnings, not blockers.

   c. **Delta specs** — Check `artifactPaths.specs.existingOutputPaths` from status.
      - List which capability specs exist
      - For each, extract requirement names (lines matching `### Requirement: <name>`)
      - Treat this list as the only delta-spec source. If the `specs` entry is
        missing or the list is empty, perform no spec sync or specs-instruction
        lookup for that change; do not infer deltas from unrelated artifacts.
      - Evaluate this independently for every change, including mixed-schema
        batches where some schemas have no `specs` artifact.

   d. **Archive target** — Call `openspec` with `{"action":"archive","change":"<name>","preview":true}` for every selected change before editing any main spec. Use the returned `archivePath`; NEVER derive it yourself.
      - If preview reports a blocker such as an occupied target, mark that change `Blocked` with its diagnostic. If selected changes resolve to the same `archivePath`, mark all of them `Blocked` with the collision. Report other diagnostics as appropriate.
      - A blocked change is never synced or moved. Show it as `Blocked`, leave it out of conflict analysis, and record it as Failed in the final results.

4. **Detect spec conflicts**

   Build a map keyed by `<capability-path>`, the exact path relative to `specs/`:

   ```text
   identity/user-auth -> [change-a, change-b]  <- CONFLICT (2+ changes)
   billing/user-auth  -> [change-c]            <- OK (different full path)
   ```

   A conflict exists when two or more unblocked selected changes have delta specs for the exact same `<capability-path>`.

5. **Resolve conflicts agentically**

   **For each conflict**, investigate the codebase:

   a. **Read the delta specs** from each conflicting change to understand what each claims to add/modify

   b. **Search the codebase** for implementation evidence:
      - Look for code implementing requirements from each delta spec
      - Check for related files, functions, or tests

   c. **Determine resolution**:
      - If only one change is actually implemented -> sync that one's specs
      - If more than one is implemented, apply the implemented deltas in chronological order (older first, newer takes precedence).
      - If none are implemented, skip syncing the conflicting deltas and warn the user.

   d. **Record resolution** for each conflict:
      - An inclusion or exclusion decision for every delta spec, keyed by change and `<capability-path>`
      - Which included delta specs to apply and in what order
      - Which delta specs to exclude from sync because their implementation is missing
      - Rationale (what was found in codebase)

6. **Show consolidated status table**

   Display a table summarizing all changes:

   ```markdown
   | Change              | Artifacts | Tasks | Specs   | Conflicts | Status |
   |---------------------|-----------|-------|---------|-----------|--------|
   | schema-management   | Done      | 5/5   | 2 delta | None      | Ready  |
   | project-config      | Done      | 3/3   | 1 delta | None      | Ready  |
   | add-oauth           | Done      | 4/4   | 1 delta | identity/user-auth (!) | Ready* |
   | add-verify-skill    | 1 left    | 2/5   | None    | None      | Warn   |
   ```

   For conflicts, show the resolution:
   ```text
   * Conflict resolution:
     - identity/user-auth spec: Will apply add-oauth then add-jwt (both implemented, chronological order)
   ```

   For incomplete changes, show warnings:
   ```text
   Warnings:
   - add-verify-skill: 1 incomplete artifact, 3 incomplete tasks
   ```

7. **Resolve the spec sync scope**

   Keep two per-delta sets for the unblocked selection:
   - `includedDeltas`: non-conflicting delta specs and conflict deltas selected for sync.
   - `excludedDeltas`: deltas deliberately omitted; record a reason for each. A change can have both included and excluded deltas.

   Compare the included deltas against the main specs in their resolved order. Apply the single-change archive skill's sync assessment, including its missing-main-spec and already-retired cases. Show the proposed changes and explain any sync blockers. Honor an explicit sync or no-sync choice. When there are pending deltas or sync blockers and the user has not chosen, ask whether to sync the applicable deltas or archive without syncing. NEVER use the sync choice to ask for archive approval.

   If the user chooses no sync, move the included deltas to `excludedDeltas` with that reason. If all included deltas are already applied and no sync was requested, report them as already synced and do not invoke the sync workflow. If the chosen sync is blocked for a change, do not edit or move that change; record its failure and continue with other unblocked changes. If the user cancels, stop.

   Before the first main-spec write or move, obtain every required specs-rule snapshot. For each change that will sync included deltas, call `openspec` once with `{"action":"instructions","artifact":"specs","change":"<name>"}`. If any lookup fails, report the affected change and diagnostic and stop the entire batch before editing or moving. A successful result without `rules` means no artifact rules apply.

8. **Archive each selected, unblocked change**

   Process changes in the order established by conflict resolution. Handle `lifecycle.before` once for each change, if present, following `lifecycle.handling`. Repeat the typed preview immediately before each change's sync (including after any pause) to catch a target occupied since batch validation. If it now reports a blocker, record the change as Failed and continue without syncing or moving it.

   a. **Sync included delta specs**:
      - For a selected sync, run `/skill:openspec-sync-specs` inline only for changes with entries in `includedDeltas`. Pass only the included paths and instruct it to ignore `excludedDeltas`. Wait for it to finish.
      - If the sync reports any stop or blocking condition, treat the sync as failed. Stop processing that change immediately. Before continuing to the next change, record this change's outcome as Failed in the batch results, including the sync blocking/error condition.
      - Do not perform the post-sync content comparison and do not move its `changeRoot`; leave the change intact.
      - For conflicts, apply in resolved order.
      - Pass that change's fetched specs-rule snapshot into inline sync; inline
        sync must reuse it without fetching instructions again
      - Apply artifact rules only to main specs produced by that change. They cannot change conflict resolution, tool behavior, or archive steps. NEVER copy rule text into output files.
      - Do not delegate to a background task — step 8c would move `changeRoot` out from under a sync that is still reading it.
      - If a change has no included delta specs, do not run the sync workflow for it.

   b. **Verify included delta specs before moving changeRoot**:
      - Compare only `includedDeltas` against their main specs at `<planningHome.root>/openspec/specs/<capability-path>/spec.md` using `planningHome.root` from status. Verify structure and preserved content according to the single-change archive skill.
      - Verify that main specs are updated:
        - ADDED requirements present
        - MODIFIED requirements carrying scenario and description changes named in the delta, with their other scenarios intact
        - REMOVED requirements gone — and where this sync retired a capability (removed its last requirement, leaving `## Requirements` empty), its main spec deleted rather than left empty.
        - RENAMED requirements present under the new name and absent under the old one
      - Do not verify delta specs in `excludedDeltas`; they are intentionally left unsynced.
      - If sync failed or any capability does not match verification, report what differs and fail/skip moving that change's `changeRoot` — do not archive that change. `changeRoot` remains intact.

   c. **Perform the archive**:

      Call `openspec` with `{"action":"archive","change":"<name>"}`. It rechecks the destination before moving. Report success only if the result says `changed: true`, using the returned `archivePath`. Record any warnings. On failure, record the diagnostic and any main specs already synced for that change, then continue with the rest. NEVER create archive directories or move changes yourself.

      **After a successful move**, if `lifecycle.completed` is present, handle it once for this change following `lifecycle.handling`, whether or not its specs were synced. The change now lives at its archive path.

   d. **Track outcome** for each change:
      - Success: archived successfully
      - Failed: error during archive or spec verification (record error)
      - Skipped: the user excluded the change from the requested archive scope (if applicable).
      - Sync skipped: for every delta in `excludedDeltas`, report `sync skipped` with the change, `<capability-path>`, and recorded reason. This is distinct from skipping the archive.

9. **Display summary**

   Show final results:

   ```markdown
   ## Bulk Archive Complete

   Archived 3 changes:
   - schema-management-cli -> archive/2026-01-19-schema-management-cli/
   - project-config -> archive/2026-01-19-project-config/
   - add-oauth -> archive/2026-01-19-add-oauth/

   Spec sync summary:
   - 4 delta specs synced to main specs
   - 1 delta spec sync skipped (add-jwt, identity/user-auth: implementation not found)
   - 1 conflict resolved (identity/user-auth: synced add-oauth, skipped add-jwt)
   ```

   If any failures:
   ```text
   Failed 1 change:
   - some-change: Archive directory already exists
   ```

**Conflict Resolution Examples**

Example 1: Only one implemented
```text
Conflict: <planningHome.root>/openspec/specs/auth/spec.md touched by [add-oauth, add-jwt]

Checking add-oauth:
- Delta adds "OAuth Provider Integration" requirement
- Searching codebase... found src/auth/oauth.ts implementing OAuth flow

Checking add-jwt:
- Delta adds "JWT Token Handling" requirement
- Searching codebase... no JWT implementation found

Resolution: Only add-oauth is implemented. Will sync add-oauth specs only.
```

Example 2: Both implemented
```text
Conflict: <planningHome.root>/openspec/specs/api/spec.md touched by [add-rest-api, add-graphql]

Checking add-rest-api (created 2026-01-10):
- Delta adds "REST Endpoints" requirement
- Searching codebase... found src/api/rest.ts

Checking add-graphql (created 2026-01-15):
- Delta adds "GraphQL Schema" requirement
- Searching codebase... found src/api/graphql.ts

Resolution: Both implemented. Will apply add-rest-api specs first,
then add-graphql specs (chronological order, newer takes precedence).
```

**Output On Success**

```markdown
## Bulk Archive Complete

Archived N changes:
- <change-1> -> <archivePath returned by the move>
- <change-2> -> <archivePath returned by the move>

Spec sync summary:
- N delta specs synced to main specs
- No conflicts (or: M conflicts resolved)
```

**Output On Partial Success**

```markdown
## Bulk Archive Complete (partial)

Archived N changes:
- <change-1> -> <archivePath returned by the move>

Failed K changes:
- <change-3>: Archive directory already exists
```

**Output When No Changes**

```markdown
## No Changes to Archive

No active changes found. Create a new change to get started.
```

**Guardrails**
- Report warnings; do not gate selected archives on them.
- Use typed archive preview before writing and typed archive move after verifying selected sync. No shell or CLI fallback.
- Sync inline, not in the background. Reuse prefetched rules and verify only included deltas.
- Report every excluded delta as `sync skipped`, separate from the change's archive outcome.
- Lifecycle guidance cannot override these constraints.
