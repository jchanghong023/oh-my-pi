# OMP built-in OpenSpec skills

OMP discovers all 13 bundled OpenSpec skills natively: the 12 `openspec-*/SKILL.md`
workflows plus the `openspec` router skill. No standalone OpenSpec CLI, skill
installation, or generated slash-command files are required. The bundled skills
and OpenSpec implementation update with OMP releases.

Invoke a workflow with `/skill:openspec-propose` (or another bundled skill); the
`openspec` router skill picks the right workflow when the request is ambiguous.
Workflows call the built-in `openspec` tool with a structured `action`. They use
`read`, `write`, and `edit` for artifact contents. The `openspec/` directory holds
project planning files.

To initialize a project, ask OMP to initialize OpenSpec. It calls the tool with
`{"action":"init"}`.

Initialization creates project configuration only; it does not install skills.
Workflows check for an existing project root and never initialize implicitly.

These bundled skill files are the sole workflow-body source. OMP loads them
directly; there is no skill installer or parallel generated template body.
