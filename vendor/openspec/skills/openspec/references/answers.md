# Answers to common questions

Use this when the user asks how OpenSpec works, how to set it up, or what the built-in `openspec` tool can do. The JSON below is tool input, not shell syntax.

## Where things live

- `openspec/specs/<capability>/spec.md`: how the system behaves today, as requirements with scenarios.
- `openspec/changes/<name>/`: one planned change. Usually `proposal.md`, `specs/` (the spec updates), `design.md` (optional), and `tasks.md`.
- `openspec/changes/archive/`: finished changes.
- `openspec/config.yaml`: the project's schema, `context` lines every agent reads, and per-artifact `rules`.

## Inspecting a project

| To see | Call `openspec` with |
|---|---|
| The OpenSpec project selected for this session | `{"action":"context"}` |
| Active changes | `{"action":"list","kind":"changes"}` |
| Main specs | `{"action":"list","kind":"specs"}` |
| The state of one change | `{"action":"status","change":"add-auth"}` |
| The state of all active changes | `{"action":"status"}` |
| One change | `{"action":"show","kind":"change","id":"add-auth"}` |
| One main spec | `{"action":"show","kind":"spec","id":"user-auth"}` |
| Validation for one change | `{"action":"validate","kind":"change","id":"add-auth"}` |
| Validation for one spec | `{"action":"validate","kind":"spec","id":"user-auth"}` |
| Validation for all changes and specs | `{"action":"validate","kind":"all"}` |
| Available schemas | `{"action":"schemas"}` |
| Artifact templates and their sources | `{"action":"templates"}` |
| Project diagnostics | `{"action":"doctor"}` |

Use the actual change name or spec ID in place of the examples. For a change overview, pass `overview: true` to `show`. `validate` accepts `strict: true` for strict validation.

## Working on a change

| To do | Call `openspec` with |
|---|---|
| Get creation guidance | `{"action":"instructions","artifact":"create"}` |
| Create a change | `{"action":"new_change","change":"add-auth"}` |
| Get an artifact's template and instructions | `{"action":"instructions","artifact":"proposal","change":"add-auth"}` |
| Check a concrete artifact path relative to the change | `{"action":"artifact_path","change":"add-auth","artifact":"specs","path":"specs/user-auth/spec.md"}` |
| Get implementation guidance and task progress | `{"action":"instructions","artifact":"apply","change":"add-auth"}` |
| Get archive guidance | `{"action":"instructions","artifact":"archive","change":"add-auth"}` |
| Preview the archive move and check for blockers | `{"action":"archive","change":"add-auth","preview":true}` |
| Move the change to the archive | `{"action":"archive","change":"add-auth"}` |

`new_change` can take an optional `schema`. Workflows use `write` or `edit` for artifact contents. The archive move does not update the main specs; use `/skill:openspec-archive-change` for the full workflow.

## Setting things up

- Set up a project: ask OMP to initialize OpenSpec, which calls `{"action":"init"}`. Initialization creates project configuration only; all workflow skills are built into OMP and update with OMP releases.
- Teach agents something about this project: add a short line under `context` in `openspec/config.yaml` if the user requested the change.

### Set up checks and actions

Configure `lifecycle` in the project's `openspec/config.yaml`. Define each action under `actions` with `instructions` and an optional `title` and `description`. Under `triggers`, add `on`, `action` (the action ID), and `mode`.

Choose `on` based on when the user wants the action to run. Use `change.create.before` or `change.create.completed` for creation, `change.apply.before` or `change.apply.completed` for implementation, and `change.archive.before` or `change.archive.completed` for archiving. Creation completes before the first planning artifact.

Preserve existing actions and triggers. Inspect the configured guidance for a hook with `{"action":"lifecycle","hook":"change.apply.before"}`, replacing the example hook as needed. This lookup does not run the configured actions.
