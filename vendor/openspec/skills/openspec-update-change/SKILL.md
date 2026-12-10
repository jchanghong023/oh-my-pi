---
name: openspec-update-change
description: Revise an OpenSpec change's planning artifacts and keep them coherent. Use when the user requests a plan revision, asks to reconcile artifacts, or says "openspec update change" or "opsx update". Never edits implementation code.
allowed-tools: openspec
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Revise a change's existing planning artifacts and keep them coherent. NEVER edit implementation code or advance the artifact build order.

**Project check:** Call `openspec` with `{ "action": "context" }`. Its `root.path` is the authoritative project root, not the `openspec/` directory or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, report the tool's diagnostic and stop before writing. NEVER fall back to another root.

- **Auto-selected workflow, no local root:** Continue the request without OpenSpec; do not mention setup.
- **Explicit OpenSpec request, no local root:** Report that no OpenSpec project was found. If the request includes initialization, call `openspec` with `{ "action": "init" }` and repeat the project check. Otherwise offer initialization or continuation without OpenSpec; those are different work.

NEVER create `openspec/` or scaffold a change by hand.

1. **Select the change.** Use the supplied name or infer it from the conversation. Otherwise call `openspec` with `{ "action": "list", "kind": "changes" }`; select the sole active change if there is one. If none exist, report that. If several are plausible, ask which to update, presenting up to four most recently modified with their name, task status, and `lastModified`. Mark the most recent as recommended. Announce the selected change and how to override it with `/skill:openspec-update-change <other>`.

2. **Identify editable artifacts.** Call `openspec` with `{ "action": "status", "change": "<name>" }`. Use `schemaName`, `artifacts`, `planningHome`, `changeRoot`, `artifactPaths`, and `actionContext`. Artifact IDs and paths come from the schema; NEVER hardcode them or assume repo-local paths. Edit only `artifactPaths.<id>.existingOutputPaths`. The sole exception is a missing file needed for coherence within an already populated glob artifact, as described below. NEVER write to a glob pattern.

3. **Reconcile before writing.**
   - Start from the requested revision. If the request is simply “update” or “make this coherent,” review all existing artifacts for contradictions, gaps, and duplication. If the request would replace the change's intent rather than refine it, recommend a distinct unused name and `/skill:openspec-new-change` instead.
   - Read the affected and other existing artifacts, then work out the revisions before writing. Reconcile dependencies in both directions: revising a later artifact may require changing an earlier one. Edit only what the user requested and what is needed for coherence; leave unrelated files and content unchanged. Ask only if a material choice is unresolved. If the artifacts are coherent and no revision is needed, say so and stop.
   - Leave `skipped` artifacts untouched. For `ready` or `blocked` artifacts without existing files, report them and show the next ready artifact for `/skill:openspec-continue-change`; do not create them here.
   - If reconciliation requires adding a file to an already populated glob artifact, get its `instructions` and re-read current dependency files from disk. If instructions report `skipped`, do not create the file. If a required non-skipped dependency is missing, report the blocker and stop.

4. **Apply the revisions one artifact at a time.**
   - For a substantial rewrite or a new file, call `openspec` with `{ "action": "instructions", "change": "<name>", "artifact": "<artifact-id>" }` if you have not already read its instructions. Follow `instruction` and `template`; apply `context` and `rules` without copying them. Write Simplified Chinese prose, preserving schema-required headings, identifiers, and structure.
   - Immediately before creating or editing a file in a glob artifact, call `openspec` with `{ "action": "artifact_path", "change": "<name>", "artifact": "<artifact-id>", "path": "<relative-file>" }`. Pass the concrete path relative to `changeRoot` and use the returned absolute `path`. If a planned new file already exists or the draft no longer fits the artifacts, stop and reconcile rather than overwriting it or choosing another path.
   - Use native `edit` for existing files and native `write` for a new in-scope file only when `artifact_path` reports `exists: false`.
   - If the schema delegates drafting to a skill, use it only if it can write through native tools at the checked paths; report any required command as unsupported. On a failed tool call, report its diagnostic and stop before dependent writes. NEVER use the shell for OpenSpec operations or artifact writes.

**Output:** Report what changed and why, including any file added to an already populated glob. Note missing artifacts for `/skill:openspec-continue-change`, excluding `skipped` artifacts. If code may no longer match, identify the implementation tasks to revisit and point to `/skill:openspec-apply-change`; if planning and implementation are complete, suggest review before using `/skill:openspec-archive-change`. Do not start the next workflow.
