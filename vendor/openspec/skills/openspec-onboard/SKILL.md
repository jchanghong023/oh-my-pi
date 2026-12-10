---
name: openspec-onboard
description: Guided onboarding for OpenSpec - walk through a complete workflow cycle with narration and real codebase work. Also use when the user says "openspec onboard" or "opsx onboard".
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Guide the user through their first complete OpenSpec workflow cycle. This is a teaching experience—you'll do real work in their codebase while explaining each step.

**Project check:** Call the `openspec` tool with `{"action":"context"}`. Use its `root.path`: the nearest ancestor project directory containing `openspec/`, not `openspec/` itself or the launch directory. On `no_openspec_root`, follow the branches below. On any other failure, report the diagnostics and stop before writing; NEVER fall back to another root.

With no local root:

- **Auto-selected**: you chose this workflow yourself, without the user naming OpenSpec, naming this skill, or invoking this skill by name. Stop using OpenSpec and answer the request normally, as you would in a project without OpenSpec. Do not ask them to set anything up and do not mention OpenSpec setup.
- **Explicit OpenSpec request**: the user named OpenSpec, named this skill, or invoked it by name. If they requested initialization, call `openspec` with `{"action":"init"}` and rerun the project check. Otherwise, offer to initialize or continue without OpenSpec.

NEVER create `openspec/` or planning materials implicitly, by hand, or through another command.

---

## Preflight

OpenSpec and its workflow skills are built into OMP. Use the `openspec` tool for workflow operations; NEVER run OpenSpec through a shell. Initialization creates project configuration, not skill or command files.

Respect the user's requested stopping point. If they want to resume an existing change, go directly to the status lookup in Phase 4 rather than asking them to pick another task. If they want only the skill reference, skip the tutorial and show it.

---

## Phase 1: Welcome

Display:

```
## Welcome to OpenSpec!

I'll walk you through a complete change cycle—from idea to implementation—using a real task in your codebase. Along the way, you'll learn the workflow by doing it.

**What we'll do:**
1. Pick a small, real task in your codebase
2. Explore the problem briefly
3. Create a change (the container for our work)
4. Build the artifacts: proposal → specs → design → tasks
5. Implement the tasks
6. Archive the completed change

Let's start by finding something to work on.
```

---

## Phase 2: Task Selection

### Codebase Analysis

Use native `find`, `grep`, and `read` to look for small improvement opportunities:

1. **TODO/FIXME comments** - Search for `TODO`, `FIXME`, `HACK`, `XXX` in code files
2. **Missing error handling** - `catch` blocks that swallow errors, risky operations without try-catch
3. **Functions without tests** - Cross-reference `src/` with test directories
4. **Type issues** - `any` types in TypeScript files (`: any`, `as any`)
5. **Debug artifacts** - `console.log`, `console.debug`, `debugger` statements in non-debug code
6. **Missing validation** - User input handlers without validation

If available and useful, read `git://` for recent activity; otherwise continue without history.

### Present Suggestions

If the user has not already chosen a task, present 3–4 specific suggestions:

```
## Task Suggestions

Based on scanning your codebase, here are some good starter tasks:

**1. [Most promising task]**
   Location: `src/path/to/file.ts:42`
   Scope: ~1-2 files, ~20-30 lines
   Why it's good: [brief reason]

**2. [Second task]**
   Location: `src/another/file.ts`
   Scope: ~1 file, ~15 lines
   Why it's good: [brief reason]

**3. [Third task]**
   Location: [location]
   Scope: [estimate]
   Why it's good: [brief reason]

**4. Something else?**
   Tell me what you'd like to work on.

Which task interests you? (Pick a number or describe your own)
```

**If nothing found:** Fall back to asking what the user wants to build:
> I didn't find obvious quick wins in your codebase. What's something small you've been meaning to add or fix?

### Scope Guardrail

If the user picks or describes something too large (major feature, multi-day work):

```
That's a valuable task, but it's probably larger than ideal for your first OpenSpec run-through.

For learning the workflow, smaller is better—it lets you see the full cycle without getting stuck in implementation details.

**Options:**
1. **Slice it smaller** - What's the smallest useful piece of [their task]? Maybe just [specific slice]?
2. **Pick something else** - One of the other suggestions, or a different small task?
3. **Do it anyway** - If you really want to tackle this, we can. Just know it'll take longer.

What would you prefer?
```

Let the user override if they insist—this is a soft guardrail.

---

## Phase 3: Explore Demo

Once a task is selected, briefly demonstrate explore mode:

```
Before we create a change, let me quickly show you **explore mode**—it's how you think through problems before committing to a direction.
```

Briefly investigate the relevant code:
- Read the file(s) involved
- Draw a quick ASCII diagram if it helps
- Note any considerations

```
## Quick Exploration

[Your brief analysis—what you found, any considerations]

┌─────────────────────────────────────────┐
│   [Optional: ASCII diagram if helpful]  │
└─────────────────────────────────────────┘

Explore mode (`/skill:openspec-explore`) is for this kind of thinking—investigating before implementing. You can use it anytime you need to think through a problem.

Now let's create a change to hold our work.
```

If exploration uncovers a decision that would change the agreed scope, ask which direction to take. Otherwise, continue with the selected task.

---

## Phase 4: Create the Change

If the user is continuing an existing change, call `openspec` with `{"action":"status","change":"<name>"}` and resume at the first unfinished phase. Do not recreate completed artifacts.

**EXPLAIN:**
```
## Creating a Change

A "change" in OpenSpec is a folder for all the thinking and planning around a piece of work. It holds artifacts such as the proposal, specs, design, and tasks.

Let me create one for our task.
```

**DO:** Call `openspec` with `{"action":"instructions","artifact":"create"}` for creation guidance. Follow the project check's root and error rules.

If `lifecycleError` is present, report its `issues` and `fix` and stop before creating any files. If `lifecycle.before` is present, handle those actions once following `lifecycle.handling`.

Create the change with a derived kebab-case name: `{"action":"new_change","change":"<name>"}`.

If creation fails, report the diagnostics and stop. Otherwise, handle `lifecycle.completed` once from the earlier response, following `lifecycle.handling`, before writing planning artifacts. If an action fails, keep the change and report what happened. If the user asks to retry, check what the action already did.

**SHOW:** Call `openspec` with `{"action":"status","change":"<name>"}`. Show the user the new `changeRoot` and its `.openspec.yaml`. Explain the schema's artifact list.

For each artifact, get `{"action":"instructions","artifact":"<id>","change":"<name>"}`, read the referenced dependencies, and follow the returned `instruction`, `template`, `context`, and `rules` without copying context or rules into the artifact. Write the artifact body in Simplified Chinese. Use native `write` for new files and `edit` for existing files. Before writing, choose a concrete path relative to `changeRoot` using `outputPath` and the schema instructions. Call `{"action":"artifact_path","change":"<name>","artifact":"<id>","path":"<relative-path>"}` and use the validated path; report and stop on failure.

The following examples use the spec-driven schema. If the active schema differs, use its actual artifact IDs, templates, and dependency order; explain the purpose of each artifact as you create it. Do not create artifacts the schema omits or marks skipped.

---

## Phase 5: Proposal

**EXPLAIN:**
```
## The Proposal

The proposal captures **why** we're making this change and **what** it involves at a high level. It's the "elevator pitch" for the work.

I'll draft one based on our task.
```

**DO:** Get instructions for `proposal` and draft the proposal.

`<capability-path>` is the spec directory relative to `specs/` (for example,
`user-auth` or `identity/user-auth`). Use the exact existing path for modified
capabilities. For new capabilities, follow the project's established spec
organization.

```
Here's what the proposal captures:

---

# Proposal

## Why

[1-2 sentences explaining the problem/opportunity]

## What Changes

[Bullet points of what will be different]

## Capabilities

### New Capabilities
- `<capability-path>`: [brief description]

### Modified Capabilities
<!-- If modifying existing behavior -->
- `<existing-capability-path>`: [brief description]

## Impact

- `src/path/to/file.ts`: [what changes]
- [other files if applicable]

---
```

Resolve any open question that changes the proposal's intent. Otherwise, save it with the native file tools as described above.

```
Proposal saved. This is your "why" document—you can always come back and refine it as understanding evolves.

Next up: specs.
```

---

## Phase 6: Specs

**EXPLAIN:**
```
## Specs

Specs define **what** we're building in precise, testable terms. They use a requirement/scenario format that makes expected behavior crystal clear.

For a small task like this, we might only need one spec file.
```

**DO:** Get instructions for `specs`. Choose and validate each concrete spec path as described above. Draft the spec:

```
Here's the spec:

---

# Spec Delta

## ADDED Requirements

### Requirement: <Name>

<Description of what the system should do>

#### Scenario: <Scenario name>

- **WHEN** <trigger condition>
- **THEN** <expected outcome>
- **AND** <additional outcome if needed>

---

This format—WHEN/THEN/AND—makes requirements testable. You can literally read them as test cases.
```

Save the spec to the validated path.

---

## Phase 7: Design

**EXPLAIN:**
```
## Design

The design captures **how** we'll build it—technical decisions, tradeoffs, approach.

For small changes, this might be brief. That's fine—not every change needs deep design discussion.
```

**DO:** Get instructions for `design` and draft the design:

```
Here's the design:

---

# Design

## Context

[Brief context about the current state]

## Goals / Non-Goals

**Goals:**
- [What we're trying to achieve]

**Non-Goals:**
- [What's explicitly out of scope]

## Decisions

### Decision 1: [Key decision]

[Explanation of approach and rationale]

---

For a small task, this captures the key decisions without over-engineering.
```

Save the design to the validated path.

---

## Phase 8: Tasks

**EXPLAIN:**
```
## Tasks

Finally, we break the work into implementation tasks—checkboxes that drive the apply phase.

These should be small, clear, and in logical order. Each group carries the tests and documentation for its own work - the last group is only for integration checks.
```

**DO:** Get instructions for `tasks` and draft the tasks based on the specs and design:

```
Here are the implementation tasks:

---

# Tasks

## 1. [Category or file]

- [ ] 1.1 [Specific task] — verify: [test, command, observable behavior, or delivered artifact]
- [ ] 1.2 [Specific task] — verify: [test, command, observable behavior, or delivered artifact]

## 2. Integration Verification

- [ ] 2.1 Verify [broader integration or system behavior] with [end-to-end test or observable result]

---

Each checkbox becomes a unit of work in the apply phase.
```

Resolve outstanding implementation-scope choices, then save the tasks to the validated path. Stop here if the user requested planning only. If they selected implementation or the full cycle, continue to Apply without asking again; if their intended next step is unclear, ask whether to implement this scope or leave the plan ready.

---

## Phase 9: Apply (Implementation)

**EXPLAIN:**
```
## Implementation

Now we implement each task, checking them off as we go. I'll announce each one and occasionally note how the specs/design informed the approach.
```

**DO:** Follow the bundled `/skill:openspec-apply-change` workflow for this change. As it works, announce each task and briefly point out where a spec or design decision guides the implementation.

If Apply pauses or is blocked, show where it stopped and wait. If Apply is unavailable, pause the tutorial here and explain that all OpenSpec skills ship with OMP.

Once Apply reports completion, summarize the work and introduce Archive.

---

## Phase 10: Archive

**EXPLAIN:**
```
## Archiving

When a change is complete, we archive it. The archive workflow handles any spec updates to carry forward and moves the change to the archive folder.

Archived changes become your project's decision history—you can always find them later to understand why something was built a certain way.
```

**DO:** If the user selected the full cycle or requested archiving, follow `/skill:openspec-archive-change` for this change. Otherwise, leave the change open and describe archiving as the next step. The archive workflow handles spec sync, preflight, lifecycle actions, and the archive move. If it pauses or cannot move the change, report where it stopped. If the skill is unavailable, end the tutorial at the completed phase rather than moving files yourself.

**SHOW** after a successful move:
```
Archived to: <archivePath reported by the archive workflow>

The change is now part of your project's history. The code is in your codebase, the decision record is preserved.
```

---

## Phase 11: Recap & Next Steps

Summarize the steps completed and explain what remains, using the example below as a guide.

```
## Congratulations!

You just went through the OpenSpec cycle:

1. **Explore** - Thought through the problem
2. **New** - Created a change container
3. **Proposal** - Captured WHY
4. **Specs** - Defined WHAT in detail
5. **Design** - Decided HOW
6. **Tasks** - Broke it into steps
7. **Apply** - Implemented the work
8. **Archive** - Preserved the record

This same rhythm works for any size change—a small fix or a major feature.

---

## Skill Reference

**The skills OMP discovers natively:**

 | Skill                              | What it does                                      |
 |------------------------------------|---------------------------------------------------|
 | `/skill:openspec`                  | Starting point when unsure which workflow to use  |
 | `/skill:openspec-explore`          | Think through problems before/during work         |
 | `/skill:openspec-propose`          | Create a change and generate all artifacts        |
 | `/skill:openspec-new-change`       | Start a new change, one artifact at a time        |
 | `/skill:openspec-continue-change`  | Continue working on an existing change            |
 | `/skill:openspec-ff-change`        | Fast-forward: create all artifacts at once        |
 | `/skill:openspec-update-change`    | Revise an existing change's plan                  |
 | `/skill:openspec-apply-change`     | Implement tasks from a change                     |
 | `/skill:openspec-verify-change`    | Verify implementation matches artifacts           |
 | `/skill:openspec-sync-specs`       | Update main specs without archiving               |
 | `/skill:openspec-archive-change`   | Archive a completed change                        |
 | `/skill:openspec-bulk-archive-change` | Archive several completed changes at once      |
 | `/skill:openspec-onboard`          | Guided first run through OpenSpec                 |

---

## What's Next?

Try `/skill:openspec-propose` on something you actually want to build. You've got the rhythm now!
```

---

## Graceful Exit Handling

### User wants to stop mid-way

If the user says they need to stop, want to pause, or seem disengaged:

If a change exists, use `{"action":"status","change":"<name>"}` to identify its saved location and progress. Explain only what has happened so far:

```
Your work is saved at <changeRoot>. To pick up where you left off later, ask OpenSpec for the status of <name>, or use the skill for your next step:
- `/skill:openspec-continue-change <name>` - Resume artifact creation
- `/skill:openspec-apply-change <name>` - Jump to implementation (if tasks exist)

The work won't be lost. Come back whenever you're ready.
```

Exit gracefully without pressure.

### User just wants skill reference

If the user says they just want to see the skills or skip the tutorial:

```
## OpenSpec Quick Reference

**The skills OMP discovers natively:**

 | Skill                              | What it does                                      |
 |------------------------------------|---------------------------------------------------|
 | `/skill:openspec`                  | Starting point when unsure which workflow to use  |
 | `/skill:openspec-explore`          | Think through problems before/during work         |
 | `/skill:openspec-propose <idea>`   | Create a change and generate all artifacts        |
 | `/skill:openspec-new-change <name>` | Start a new change, one artifact at a time       |
 | `/skill:openspec-continue-change <name>` | Continue an existing change                 |
 | `/skill:openspec-ff-change <name>` | Fast-forward: create all artifacts at once        |
 | `/skill:openspec-update-change <name>` | Revise an existing change's plan              |
 | `/skill:openspec-apply-change <name>` | Implement tasks from a change                  |
 | `/skill:openspec-verify-change <name>` | Verify implementation matches artifacts       |
 | `/skill:openspec-sync-specs <name>` | Update main specs without archiving              |
 | `/skill:openspec-archive-change <name>` | Archive a completed change                   |
 | `/skill:openspec-bulk-archive-change` | Archive several completed changes at once     |
 | `/skill:openspec-onboard`          | Guided first run through OpenSpec                 |

Try `/skill:openspec-propose` to start your first change.
```

Exit gracefully.

---

## Guardrails

- Explain, do, and show each applicable phase. Pause only for a user decision that changes the task, implementation scope, or next workflow step.
- Keep narration light during implementation—teach without lecturing.
- **Handle exits gracefully**—never pressure the user to continue
- **Use real codebase tasks**—don't simulate or use fake examples
- **Adjust scope gently**—guide toward smaller tasks but respect user choice
