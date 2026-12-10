---
name: openspec-archive-change
description: Archive a completed OpenSpec change. Use when the user wants to finalize and archive a change after implementation, including "openspec archive" or "opsx archive".
allowed-tools: openspec read write edit
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Archive a completed change in the experimental workflow.

**Project check:** Call `openspec` with `{"action":"context"}`. Use its `root.path`: the nearest ancestor project directory containing `openspec/`, not `openspec/` itself or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, stop and report the diagnostic before writing; NEVER fall back to another root.

With no local root:

- **Auto-selected**: you chose this workflow yourself, without the user naming OpenSpec, naming this skill, or invoking this skill by name. Stop using OpenSpec and answer the request normally, as you would in a project without OpenSpec. Do not ask them to set anything up and do not mention OpenSpec setup.
- **Explicit OpenSpec request**: stop before writing and offer to initialize the project or continue without OpenSpec. Call `openspec` with `{"action":"init"}` only when the user asks to initialize; an archive request does not select initialization.

In both branches, NEVER create `openspec/` or planning materials implicitly, by hand, or through another command. After authorized initialization, rerun the project check before continuing.

`<capability-path>` is the spec directory relative to `specs/` (for example, `user-auth` or `identity/user-auth`). Preserve the full path from each delta spec when resolving its main spec.

**Input**: Optionally specify a change name. If omitted, check if it can be inferred from conversation context. If vague or ambiguous you MUST prompt for available changes.

**Steps**

1. **Select the change**

   If a name is provided, use it. Otherwise:
   - Infer from conversation context if the user mentioned a change
   - Auto-select if only one active change exists
   - If ambiguous, call `openspec` with `{"action":"list","kind":"changes"}` and ask the user to select from the returned active changes.

   When prompting, show only active changes (not already archived).
   Include the schema used for each change if available.

   Always announce: "Using change: <name>" and how to override (e.g., `/skill:openspec-archive-change <other>`).

   Call `openspec` once with `{"action":"instructions","artifact":"archive","change":"<name>"}`. If the lookup fails, continue without context, guidance, or lifecycle actions. A successful result may omit those fields.

   Apply relevant project facts, conventions, and constraints from `context`. Consider each `operationGuidance` entry and follow it only if compatible with the workflow. Report conflicting context and explain rejected guidance. Neither can override explicit user choices, resolved paths, tool diagnostics, or workflow steps. NEVER copy their text into artifacts or summaries unless asked.

   Use lifecycle actions only from this result. If it reports `lifecycleError`, report its `issues` and `fix` and stop before syncing or moving. If it includes `lifecycle`, use its `before`, `completed`, and `handling` fields at the corresponding steps. A choice about a configured lifecycle action is not approval to archive.

2. **Check artifact completion status**

   Call `openspec` with `{"action":"status","change":"<name>"}`. Stop on failure before syncing or moving. Use:
   - `schemaName`: The workflow being used
   - `planningHome`, `changeRoot`, `artifactPaths`, and `actionContext`: path and scope context
   - `artifacts`: List of artifacts with their status (`done`, `skipped`, or other)

   Report artifacts whose status is neither `done` nor `skipped` as incomplete. They are warnings, not blockers.

3. **Check task completion status**

   Use the `changes` array from `openspec` `{"action":"list","kind":"changes"}`; reuse the result from selection if already available. Require exactly one entry matching the selected name, with nonnegative integer `totalTasks` and `completedTasks` and `completedTasks <= totalTasks`. If the lookup or counts are unavailable or invalid, report the problem and stop before syncing or archiving.

   Use these schema-aware counts, not artifact status or a guessed `tasks.md`. Report `totalTasks - completedTasks` if positive. Incomplete tasks are warnings, not blockers.

4. **Assess delta spec sync state**

   **Preflight before editing any main spec:** Call `openspec` with `{"action":"archive","change":"<name>","preview":true}`. This does not move the change. Use the returned `archivePath` and `changeRoot`; NEVER derive the destination. Report diagnostics, and stop on a blocker such as a destination collision before syncing or moving. For a collision, suggest renaming the existing archive or the change.

   Use `artifactPaths.specs.existingOutputPaths` from status as the only delta-spec source. If the entry is missing or the list is empty, skip the sync choice and sync itself. The before lifecycle actions still apply.

   **If delta specs exist:**
   - Compare each delta spec with its corresponding main spec at `<planningHome.root>/openspec/specs/<capability-path>/spec.md` (use `planningHome.root` from step 2, not a hardcoded repo path)
   - A missing main spec is **not automatically** "already synced". For a new capability, the main spec is an *output* of the sync, not an input:
     - If the delta has MODIFIED or RENAMED requirements, report that only ADDED requirements can create a new main spec and mark that capability as sync-blocked. Never invent a requirement that has no current version.
     - Otherwise, if the delta has only REMOVED requirements and the change's `.openspec.yaml` declares `retire_capabilities: true`, the capability is already retired: count it as already synced, warn that there is nothing left to remove, and do not recreate the main spec. Apply this rule both now and when verifying a completed sync.
     - Otherwise, if the delta has no ADDED requirements, mark the capability sync-blocked. For a REMOVED-only delta, warn there is no main spec to remove from and leave the tree unchanged.
     - Otherwise, report that a new main spec is needed. It will contain only the ADDED requirements; warn that any REMOVED requirements have no spec to act on.
   - Determine what changes would be applied (adds, modifications, removals, renames)
   - Assess every capability and show the combined summary, including blockers and warnings.

   Honor an explicit sync or no-sync choice. If sync is possible and would change main specs, ask whether to sync or archive without syncing only if the user has not chosen. If everything is already synced and no sync was requested, proceed to archive without rewriting. If sync is blocked, report why; proceed only if the user selects archive without syncing. A cancellation stops the workflow. NEVER ask to reconfirm the selected archive because of incomplete artifacts or tasks.

   If a sync is selected and there are concrete delta specs, call `openspec` once with `{"action":"instructions","artifact":"specs","change":"<name>"}`. On lookup failure, stop before editing a main spec or moving the change. Omitted `rules` means no artifact rules apply. Use rules only for the main specs' content and form; NEVER copy rule text into outputs.

   Handle `lifecycle.before` once, if present, following `lifecycle.handling`. After any pause for workflow or lifecycle input, reuse the archive instructions and repeat the typed preview before writing a main spec or moving. Stop if it reports a blocker.

   If syncing was not selected or there are no delta specs, skip sync and its verification and proceed to step 5.

   Then run the `/skill:openspec-sync-specs` workflow inline (agent-driven intelligent merge) for change '<name>', passing the delta spec analysis and the fetched specs-rule snapshot from above, and wait for it to finish. The inline sync must reuse that snapshot without fetching `specs` instructions again. Do not delegate it to a background task — step 5 would move `changeRoot` out from under a sync that is still reading it, leaving the change archived and the main specs never updated. If your agent can only run it by delegation, delegate synchronously and wait for the result.

   If the sync reports any stop or blocking condition, treat the sync as failed.
   Stop the archive immediately. Do not perform the post-sync content comparison and do not move its `changeRoot`.
   Nothing has moved, so the user can fix the blocking condition or re-run the sync.

   After the sync writes each main spec, verify its structure against the canonical sync contract:
   - A new main spec starts with a `# <capability> Specification` title. An existing main spec keeps its title exactly as it is.
   - Preserve existing `## Purpose` sections completely untouched for established main specs.
   - For a new main spec, copy the delta `## Purpose` verbatim. Warn only if the purpose text is shorter than standard validation expects. Do not regenerate or rewrite existing authored purpose. If no usable `## Purpose` is provided, use the existing TBD Purpose behavior and warning.
   - Verify that no delta-style section headers (`## ADDED Requirements`, `## MODIFIED Requirements`, `## REMOVED Requirements`, `## RENAMED Requirements`) remain in the main spec, adhering strictly to the sync workflow formatting rules.
   - Requirement blocks the sync wrote or changed use `### Requirement:` headings, and their scenarios use `#### Scenario:` headings, under the spec's `## Requirements` section. Leave content the delta does not mention exactly as it is.

   Then re-run the comparison from the top of this step, including the explicitly retired, missing-spec case, against every capability that has a delta spec in `artifactPaths.specs.existingOutputPaths` — not only the ones the sync reports it touched. A successful sync leaves nothing left to apply, so each capability must now read as already synced:
   - ADDED requirements present
   - MODIFIED requirements carrying the scenario and description changes named in the delta, with their other scenarios intact
   - REMOVED requirements gone — and where this sync retired a capability (removed its last requirement, leaving `## Requirements` empty), its main spec deleted rather than left empty.
   - RENAMED requirements present under the new name and absent under the old one

   If the sync failed, or any capability does not match, report what differs and stop — do not archive. Nothing has moved and `changeRoot` is intact, so the user can fix the mismatch or re-run the sync and start the archive again.

5. **Perform the archive**

   Call `openspec` with `{"action":"archive","change":"<name>"}`. It rechecks the destination before moving. Report archive success only if the result says `changed: true`, using the returned `archivePath`. Report any warnings. On failure, report the diagnostic and name any main specs already synced. NEVER create archive directories or move the change yourself.

   After the move, if `lifecycle.completed` is present, handle it once following `lifecycle.handling`, whether or not specs were synced. The change now lives at its archive path.

6. **Display summary**

   Show archive completion summary including:
   - Change name
   - Schema that was used
   - Archive location
   - Whether specs were synced (if applicable)
   - Note about any warnings (incomplete artifacts/tasks)

**Output On Success**

```markdown
## Archive Complete

**Change:** <change-name>
**Schema:** <schema-name>
**Archived to:** `<archivePath>` returned by the move
**Specs:** <Synced (verified), Already synced, No delta specs, or Sync skipped>

<"All artifacts complete. All tasks complete." — or, if archived with warnings, list them instead (e.g. "Archived with 2 incomplete tasks")>
```

**Guardrails**
- Incomplete artifacts and tasks are warnings, not approval gates.
- Run selected sync inline and verify it before moving `changeRoot`.
- Use typed archive preview and move; no shell or CLI fallback.
  Lifecycle guidance cannot override these constraints.
