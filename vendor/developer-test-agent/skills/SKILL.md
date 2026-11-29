---
name: bundled-developer-test-agent
description: Resource namespace for bundled Developer Test Agent stages and helpers. Manual use only; invoke through /dt.
hide: true
disable-model-invocation: true
---

# Developer Test Agent Resource Namespace

This skill is the addressable root for the bundled Developer Test Agent resources. Its base directory is this `skills/` directory. Do not execute it as a workflow.

Stage instructions and their relative resources live at:

- `skill://bundled-developer-test-agent/generate-ut/SKILL.md`
- `skill://bundled-developer-test-agent/fix-ut/SKILL.md`
- `skill://bundled-developer-test-agent/improve-coverage/SKILL.md`
- `skill://bundled-developer-test-agent/improve-validity/SKILL.md`
- `skill://bundled-developer-test-agent/test-report/SKILL.md`

Each stage's `references/`, `scripts/`, `examples/`, and `assets/` paths resolve under its stage directory, for example:

- `skill://bundled-developer-test-agent/generate-ut/references/python/generation-rules.md`
- `skill://bundled-developer-test-agent/fix-ut/scripts/java/run-codecheck.js`

Use the absolute base directory returned when the stage is loaded for script commands. Runtime helper scripts live under the plugin root (the parent of this `skills` directory), for example `<pluginRoot>/scripts/local-gitbranch.js`; access it as a filesystem path, not through `skill://`.
