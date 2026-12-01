# Answers to common questions

Use this when the user asks how OpenSpec works or how to set it up. Check an answer against the CLI's own help (`omp openspec <command> --help`) before you rely on a flag.

## Where things live

- `openspec/specs/<capability>/spec.md`: how the system behaves today, as requirements with scenarios.
- `openspec/changes/<name>/`: one planned change. Usually `proposal.md`, `specs/` (the spec updates), `design.md` (optional), and `tasks.md`.
- `openspec/changes/archive/`: finished changes.
- `openspec/config.yaml`: the project's schema, `context` lines every agent reads, and per-artifact `rules`.

## Checking things

- What is in progress: `omp openspec list`. The specs: `omp openspec list --specs`.
- Where one change stands: `omp openspec status --change "<name>"`.
- Read a change or a spec: `omp openspec show "<name>"`.
- Check the files are well formed: `omp openspec validate "<name>"`, or `omp openspec validate --all`.
- A dashboard of everything: `omp openspec view`.

## Setting things up

- Set up a project: `omp openspec init`. Initialization creates project configuration only; all workflow skills are built into OMP and update with OMP releases.
- Teach agents something about this project: add a short line under `context` in `openspec/config.yaml`. Edit the file only after the user approves the wording.
- See or change the artifact workflow: `omp openspec schemas` lists the schemas, `omp openspec templates` shows where each artifact's template comes from.

### Set up checks and actions

Configure `lifecycle` in the project's `openspec/config.yaml`. Define each action under `actions` with `instructions` and an optional `title` and `description`. Under `triggers`, add `on`, `action` (the action ID), and `mode`.

Choose `on` based on when the user wants the action to run. Use `change.create.before` or `change.create.completed` for creation, `change.apply.before` or `change.apply.completed` for implementation, and `change.archive.before` or `change.archive.completed` for archiving. Create completes before the first planning artifact. Use `auto` to run the action automatically or `suggest` to ask first.

Preserve existing actions and triggers. Confirm the proposed configuration with the user before editing. Validate it with `omp openspec lifecycle actions`.

## Something is wrong

- Run `omp openspec doctor` and read what it reports.
- To tell the maintainers, use `omp openspec feedback "<message>"`, after the user approves the message.
