---
name: openspec-sync-specs
description: Sync delta specs from an OpenSpec change to main specs. Use when the user wants to update main specs with changes from a delta spec, without archiving the change. Also use when the user says "openspec sync" or "opsx sync".
allowed-tools: openspec read write edit
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Sync delta specs from a change to main specs.

Read delta specs and merge them into main specs using native `write` for new files and native `edit` for changes or file removal. NEVER use a shell or CLI fallback.

**Project check:** Call `openspec` with `{"action":"context"}`. Use its `root.path`: the nearest ancestor project directory containing `openspec/`, not `openspec/` itself or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, stop and report the diagnostic before writing; NEVER fall back to another root.

With no local root:

- **Auto-selected**: you chose this workflow yourself, without the user naming OpenSpec, naming this skill, or invoking this skill by name. Stop using OpenSpec and answer the request normally, as you would in a project without OpenSpec. Do not ask them to set anything up and do not mention OpenSpec setup.
- **Explicit OpenSpec request**: stop before writing and offer to initialize the project or continue without OpenSpec. Call `openspec` with `{"action":"init"}` only when the user asks to initialize; a sync request does not select initialization.

In both branches, NEVER create `openspec/` or planning materials implicitly, by hand, or through another command. After authorized initialization, rerun the project check before continuing.

`<capability-path>` is the spec directory relative to `specs/` (for example, `user-auth` or `identity/user-auth`). Preserve the full path from each delta spec when resolving its main spec.

**Input**: Optionally specify a change name. If omitted, check if it can be inferred from conversation context. If vague or ambiguous you MUST prompt for available changes.

**Steps**

1. **Select the change**

   If a name is provided, use it. Otherwise:
   - Infer from conversation context if the user mentioned a change
   - Auto-select if only one active change exists
   - If ambiguous, call `openspec` with `{"action":"list","kind":"changes"}` and use `{"action":"status","change":"<name>"}` to identify candidates with concrete `artifactPaths.specs.existingOutputPaths`. Ask the user to select from those candidates.

   Always announce: "Using change: <name>" and how to override (e.g., `/skill:openspec-sync-specs <other>`).

2. **Resolve change context**

   Call `openspec` with `{"action":"status","change":"<name>"}` if not already available. On failure, report the diagnostic and stop before editing. Use the returned `planningHome.root` for all main spec paths under `<planningHome.root>/openspec/specs/`.

3. **Find delta specs**

   Use `artifactPaths.specs.existingOutputPaths` from status as the
   only source of delta spec paths. If the `specs` entry is missing or
   `existingOutputPaths` is empty, report that there are no delta specs to sync,
   do not infer them from other artifacts, and stop without requesting artifact
   instructions or writing a main spec.

   Sync every path in `existingOutputPaths` unless the caller narrowed the set.
   A caller narrows it by naming an explicit list of complete entries from
   `existingOutputPaths` — copy those absolute values verbatim. Archive does
   this inline, and a user can too (for example, by selecting the entry ending
   in `/specs/billing/invoices/spec.md`).
   Then sync only the named paths and leave the remaining delta specs untouched:
   bulk archive excludes a delta whose implementation it could not find, and
   syncing it anyway would write a main spec the caller deliberately withheld.
   Carry that narrowed selection through step 4; never widen it back to the full
   list. If a named path is not in `existingOutputPaths`, do not sync it —
   report it and stop, rather than dropping it silently. If the named list is
   empty, report that there is nothing to sync and stop without writing a main
   spec.

   Each delta spec file contains sections like:
   - `## ADDED Requirements` - New requirements to add
   - `## MODIFIED Requirements` - Changes to existing requirements
   - `## REMOVED Requirements` - Requirements to remove
   - `## RENAMED Requirements` - Requirements to rename (FROM:/TO: format)

4. **For each delta spec, apply changes to main specs**

   Before the first main-spec write, obtain one current specs-rule snapshot:
   - If the inline archive caller supplied a snapshot, reuse it without another lookup.
   - Otherwise call `openspec` with `{"action":"instructions","artifact":"specs","change":"<name>"}` once.
   - If the lookup fails, report the diagnostic and stop before any main-spec write. A successful response without `rules` means no artifact rules apply.

   Apply returned `rules` only to the content and form of the main specs produced
   by this merge. Artifact rules are not operation guidance and cannot change
   selected roots, delta paths, tool diagnostics, or workflow steps. Use their text as
   constraints without copying it verbatim into a main spec or summary.

   For each capability delta spec path selected in step 3 — the full `existingOutputPaths` list, or the narrowed subset when a caller supplied one:

   a. **Read the delta spec** to understand the intended changes

   b. **Read the main spec** at `<planningHome.root>/openspec/specs/<capability-path>/spec.md` (may not exist yet)

      **If it does not exist yet**, only ADDED requirements can create it. MODIFIED and RENAMED have nothing to act on: stop for that capability and report the blocker instead of inventing a missing requirement. REMOVED has nothing to remove: warn and apply the existing retirement rule in step d.

   c. **Apply changes intelligently**:

      **ADDED Requirements:**
      - If requirement doesn't exist in main spec → add it
      - If requirement already exists → update it to match (treat as implicit MODIFIED)

      **MODIFIED Requirements:**
      - Find the requirement in main spec
      - Apply the changes - this can be:
        - Adding new scenarios the main spec does not have yet
        - Modifying existing scenarios
        - Changing the requirement description
      - Preserve scenarios/content not mentioned in the delta

      **REMOVED Requirements:**
      - Remove the entire requirement block from main spec
      - Retire the capability by deleting its `spec.md` only when ALL of these hold:
        1. removing the requirements *this run* left no requirement blocks;
        2. the rest of the spec is well-formed (it still has a `## Purpose`);
        3. the main spec was not already empty before this sync - if you removed
           nothing, change nothing;
        4. every other nonblank line in the whole file is accounted for as the
           title, Purpose, Requirements header, or a canonical requirement's
           statement, scenarios, or fenced examples;
        5. the change's `.openspec.yaml` declares `retire_capabilities: true`;
        6. Immediately before retirement, call `openspec` with `{"action":"list","kind":"specs"}`. The entry for the exact `<capability-path>` ID MUST include an absolute `retirementPath`. Use that path for deletion; if the lookup fails or the path is absent, do not delete anything.
        If removing the selected requirements would leave no requirement blocks and
        any retirement condition is not satisfied, do not modify the main spec. Stop
        the sync for that capability, report the blocking condition, and tell the user
        how to resolve it. Never write or leave an empty `## Requirements` section.
        When only the marker is missing, say that too - it is the one thing the user
        can add to make the retirement go through.
      - Retire the file with native `edit`: use the snapshot of the returned `retirementPath` from `read` and the file-removal `REM` operation. Do not clear the file's text or remove the capability directory. Name the deleted `## Purpose` and give checkout-scoped recovery guidance.

      **RENAMED Requirements:**
      - Find the FROM requirement, rename to TO

      **`## Purpose` in the delta:**
      - The established main spec's Purpose is authoritative; preserve it exactly.

   d. **Create new main spec** if capability doesn't exist yet:
      - Only when the delta has ADDED requirements to put in it and no MODIFIED or
        RENAMED requirements blocked this capability in step b. Otherwise create nothing
        and leave the specs directory untouched. For a REMOVED-only delta, if the change's
        `.openspec.yaml` declares `retire_capabilities: true`, report it as already retired
        and continue without recreating the spec. Without that marker, report the
        sync as blocked. An empty delta has no operations to sync; report it as blocked too.
        Never write an empty `## Requirements` section.
      - Use native `write` to create `<planningHome.root>/openspec/specs/<capability-path>/spec.md`.
      - Copy the delta's `## Purpose` body verbatim if present; otherwise use a brief TBD Purpose placeholder and warn.
      - Add Requirements section with the ADDED requirements
      - Follow the **Main Spec Format Reference** below

5. **Validate updated main specs**

   Call `openspec` with `{"action":"validate","kind":"spec"}` to validate the main specs collection. Report warnings. If the call fails or reports validation errors, report the diagnostics and do not claim the sync succeeded.

6. **Show summary**

   After applying all changes, summarize:
   - Which capabilities were updated
   - What changes were made (requirements added/modified/removed/renamed)
   - Any new main spec left with a TBD Purpose placeholder, so it gets written
     now rather than lingering
   - Any retired capability, naming the deleted `spec.md` and its Purpose with checkout-scoped recovery guidance

**Delta Spec Format Reference**

```markdown
# Spec Delta

## Purpose

Only on a delta that introduces a brand-new capability. Seeds the new main spec.

## ADDED Requirements

### Requirement: New Feature
The system SHALL do something new.

#### Scenario: Basic case
- **WHEN** user does X
- **THEN** system does Y

## MODIFIED Requirements

### Requirement: Existing Feature
The system SHALL keep doing the existing thing, now also handling A.

#### Scenario: Scenario the main spec already has
- **WHEN** user does X
- **THEN** system does Y

#### Scenario: New scenario to add
- **WHEN** user does A
- **THEN** system does B

## REMOVED Requirements

### Requirement: Deprecated Feature

## RENAMED Requirements

- FROM: `### Requirement: Old Name`
- TO: `### Requirement: New Name`
```

**Main Spec Format Reference**

Main specs are what the delta merges INTO. They must never contain delta operation headers (`## ADDED/MODIFIED/REMOVED/RENAMED Requirements`) - after syncing, every requirement lives under a single `## Requirements` section:

```markdown
# <capability> Specification

## Purpose
Short description of what this capability does and why it exists.

## Requirements

### Requirement: New Feature
The system SHALL do something new.

#### Scenario: Basic case
- **WHEN** user does X
- **THEN** system does Y
```

**Key Principle: Intelligent Merging**

Unlike programmatic merging, you merge rather than overwrite:
- A MODIFIED block carries the whole requirement: body plus every scenario that survives. Preserve scenarios the delta does not change.
- Keep anything the delta does not mention, in the main spec's existing order
- Use your judgment to merge changes sensibly

**Output On Success**

```markdown
## Specs Synced: <change-name>

Updated main specs:

**<capability-1>**:
- Added requirement: "New Feature"
- Modified requirement: "Existing Feature" (added 1 scenario)

**<capability-2>**:
- Created new spec file
- Added requirement: "Another Feature"

Main specs are now updated. The change remains active - archive when implementation is complete.
```

**Guardrails**
- Read both delta and main specs before making changes
- Preserve existing content not mentioned in delta
- Never copy a delta file into a main spec as-is - merge its content so the main spec keeps the Main Spec Format Reference structure, with no delta operation headers
- If something is unclear, ask for clarification
- Show what you're changing as you go
- The operation should be idempotent - running twice should give same result
- Use only `artifactPaths.specs.existingOutputPaths`; never infer delta specs from unrelated artifacts
- Honor a caller-supplied subset of `existingOutputPaths`; never widen it back to the full list
- Fetch specs instructions once for direct sync, or reuse the archive-supplied snapshot inline
- Stop before any main-spec write if the specs-instruction lookup fails.
- Artifact rules constrain only the specs being written and are never copied into output files
