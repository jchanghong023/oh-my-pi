---
name: openspec-new-change
description: Start a new OpenSpec change by scaffolding it and showing the first artifact instructions. Use when the user requests structured step-by-step planning, "openspec new change", or "opsx new".
allowed-tools: openspec
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Scaffold a change and show its first artifact instructions. NEVER write artifact bodies or edit project code in this workflow.

**Project check:** Call `openspec` with `{ "action": "context" }`. Its `root.path` is the authoritative project root, not the `openspec/` directory or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, report the tool's diagnostic and stop before writing. NEVER fall back to another root.

- **Auto-selected workflow, no local root:** Continue the request without OpenSpec; do not mention setup.
- **Explicit OpenSpec request, no local root:** Report that no OpenSpec project was found. If the request includes initialization, call `openspec` with `{ "action": "init" }` and repeat the project check. Otherwise offer initialization or continuation without OpenSpec; those are different work.

NEVER create `openspec/` or scaffold a change by hand.

1. **Identify the change.** Accept a kebab-case name or derive one from the description (e.g. “add user authentication” → `add-user-auth`). If the request does not specify what to build or fix, ask for a description. If the supplied name is invalid, ask for a valid one.
2. **Choose the schema.** Use the configured default unless the user selects a specific schema. If they ask which workflows exist, call `openspec` with `{ "action": "schemas" }` and show the options; let them choose when the choice determines which workflow to create.
3. **Read creation instructions.** Skip to step 5 if continuing an existing change. Otherwise call `openspec` with `{ "action": "instructions", "artifact": "create" }`. On a root diagnostic, follow the project check; on any other failure, report the diagnostic and stop. If `lifecycleError` is present, report its `issues` and `fix` and stop. Use lifecycle actions only from these instructions: handle `lifecycle.before` once before creation, following `lifecycle.handling` and each action's `instructions`. A decision about a configured action is not approval to create the change. NEVER use the shell for OpenSpec operations.
4. **Scaffold the change.** Call `openspec` with `{ "action": "new_change", "change": "<name>" }`; include `"schema": "<schema-name>"` only if selected. If the tool reports a name collision, suggest continuing the existing change or choosing a different name; on any other failure, report the diagnostic and stop. After success, handle `lifecycle.completed` once from the same instructions, following the same handling. If an action fails, keep the scaffold and report the failure; before retrying, inspect what it already did.
5. **Show the first ready artifact.** Call `openspec` with `{ "action": "status", "change": "<name>" }`. Use `planningHome`, `changeRoot`, `artifactPaths`, and `nextSteps` instead of assuming repo-local paths. For the first artifact marked `ready`, call `openspec` with `{ "action": "instructions", "change": "<name>", "artifact": "<artifact-id>" }`. If none are ready, report status and any blockers. On tool failure, report the diagnostic.

**Output:** Report the change name and location, schema and artifact sequence, progress (N/M complete), and the first ready artifact's template if available. Point to `/skill:openspec-continue-change` to draft it. Stop without writing artifacts.
