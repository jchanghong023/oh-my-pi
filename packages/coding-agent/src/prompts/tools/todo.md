For `start` or `done`, copy the exact task title from the latest todo result into `task`, without the checkbox or status label. NEVER paraphrase it or use an ID.
If the exact title is unknown or the update reports "not found", call {"op":"view"} and wait for its result before retrying.
`todo` NEVER takes a turn of its own: emit it in the same response as your next real tool call (parallel tool calls), `init` beside the first read or action, `done`/`start` beside the next action or check. A response whose only call is `todo` wastes a full model round trip.
Set `op` to the operation name. Other fields are `list`, `items`, `task`, and `phase`. Use `items` for an array of task titles. Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"append","items":["Run smoke check"]}`
- `{"op":"done","task":"Read config"}`
`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1). Unique, stable task/phase names; lost text: view, NEVER guess.
`append` requires `items`; omitted `phase` uses the in-progress task's phase, else the first pending task's phase, else the last phase, else a new `Tasks` phase. Supply `phase` to target another phase; an empty name is invalid.
Initialize a list before work for 3+ steps or requested task sets. `init` replaces the current list and discards its task statuses. Every title supplied to `init` becomes a new open task. To revise the current plan while keeping completed tasks, use `append` to add work and `rm` with the exact `task` title to remove obsolete open tasks. MUST list EVERY user item separately (phased/numbered/bulleted/N). NEVER omit or remember leftovers.
For progress updates, use the latest todo result as the source of truth, report the actual in-progress task even if its phase label is stale, and never call `init` just to rename or regroup phases.
After successful mutation: no active means earliest pending starts (phase order); multiple active means only earliest stays. Done out of order may rewind pointer but NEVER reopen completed. Mark done immediately; follow phase order.
