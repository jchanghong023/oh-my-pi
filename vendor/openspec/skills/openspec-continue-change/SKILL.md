---
name: openspec-continue-change
description: Continue working on an OpenSpec change by creating the next artifact. Use when the user wants to progress their change, create the next artifact, or continue their workflow. Also use when the user says "openspec continue" or "opsx continue".
allowed-tools: openspec
license: MIT
compatibility: Requires OMP with built-in OpenSpec; skills are discovered natively and updated with OMP releases.
metadata:
  author: openspec
  version: "1.0"
disable-model-invocation: true
---

Continue planning by creating ONE artifact, which may consist of multiple files. NEVER edit project code or start implementation here.

**Project check:** Call `openspec` with `{ "action": "context" }`. Its `root.path` is the authoritative project root, not the `openspec/` directory or the launch directory. On `no_openspec_root`, follow the branches below. For any other failure, report the tool's diagnostic and stop before writing. NEVER fall back to another root.

- **Auto-selected workflow, no local root:** Continue the request without OpenSpec; do not mention setup.
- **Explicit OpenSpec request, no local root:** Report that no OpenSpec project was found. If the request includes initialization, call `openspec` with `{ "action": "init" }` and repeat the project check. Otherwise offer initialization or continuation without OpenSpec; those are different work.

NEVER create `openspec/` or scaffold a change by hand.

1. **Select the change.** Use the supplied name or infer it from the conversation. Otherwise call `openspec` with `{ "action": "list", "kind": "changes" }`; select the sole active change if there is one. If none exist, report that. If several are plausible, ask which to continue, presenting up to four most recently modified with their name, task status, and `lastModified`. Mark the most recent as recommended. Announce the selected change and how to override it with `/skill:openspec-continue-change <other>`.

2. **Read status.** Call `openspec` with `{ "action": "status", "change": "<name>" }`. Use `schemaName`, the artifact statuses (`done`, `skipped`, `ready`, `blocked`), `isPlanningComplete`, `planningHome`, `changeRoot`, `artifactPaths`, and `actionContext`. Use schema-defined paths and order; do not assume repo-local paths.

3. **Choose the next artifact.**
   - First check for a partly written glob artifact: `done` means at least one file matches, not that every expected file exists. For each `done` glob artifact, get its instructions and read completed dependencies from disk to determine expected files. If instructions report `skipped`, leave it alone. For spec-driven `specs`, read the proposal and expect one `specs/<capability-path>/spec.md` for each listed capability, preserving nested capability paths.
   - Check each expected path with `artifact_path` as described below. If any files are missing, use step 4 to write only the missing files of that artifact; that counts as the one artifact for this invocation. If it matters whether a file was intentionally omitted and the artifacts do not resolve that, ask.
   - Otherwise, if `isPlanningComplete` is true, show status and schema, point to `/skill:openspec-apply-change` for implementation, and stop.
   - Otherwise, choose the first `ready` artifact in status order. Leave `skipped` artifacts untouched. If none are ready, show status and report the blockers.

4. **Write the selected artifact.**
   - Call `openspec` with `{ "action": "instructions", "change": "<name>", "artifact": "<artifact-id>" }` if you have not already read the selected artifact's instructions. Use `instruction` and `template`; apply `context` and `rules` without copying them. Use `dependencies` to re-read completed dependency files from disk, excluding skipped dependencies. If instructions report `skipped`, do not write this artifact; use status to find the next ready one.
   - Use a literal `resolvedOutputPath` as returned. For a glob, choose each concrete path relative to `changeRoot` from the schema and artifacts. Immediately before writing, call `openspec` with `{ "action": "artifact_path", "change": "<name>", "artifact": "<artifact-id>", "path": "<relative-file>" }`. Use its absolute `path` only if `exists` is false.
   - Use native `write` for new artifact files. If the schema delegates drafting to a skill, use it only if it can write through native tools at the checked paths; report any required command as unsupported. Write artifacts in Simplified Chinese and preserve schema-required headings, identifiers, and structure. Verify each file exists at its intended path.
   - Ask about material uncertainty before drafting, not for approval to create the selected artifact. On a failed tool call, report its diagnostic and stop before dependent writes. NEVER use the shell for OpenSpec operations or artifact writes.

5. **Report progress and stop.** Refresh status with `{ "action": "status", "change": "<name>" }`. Report the artifact and files created, schema, progress (N/M complete), and what is now unlocked. Stop after one artifact; `/skill:openspec-continue-change` handles the next one.
