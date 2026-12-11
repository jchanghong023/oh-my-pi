/**
 * Pure constants describing the shipped bundled workflows.
 *
 * Import-free by design: `scripts/embed-bundled-workflows.ts` checks this
 * inventory at build time on hosts without the native addon, so it must never
 * reach `@oh-my-pi/pi-natives` through discovery or process helpers.
 */

/** Workflows exposed as skills; `developer-test-agent` is consumed elsewhere, not scanned here. */
export const BUNDLED_WORKFLOW_DISCOVERY_NAMES = ["openspec", "superpowers"] as const;

/**
 * Immutable inventory of runnable entrypoints under `vendor/superpowers`.
 * Support-only files such as `brainstorming/scripts/helper.js` (injected into
 * the served page by `server.cjs`) and the `.ts` debugging example are not
 * scripts a user can run through `omp superpowers`.
 */
export const SUPERPOWERS_SCRIPT_PATHS: ReadonlySet<string> = new Set([
	"skills/brainstorming/scripts/server.cjs",
	"skills/brainstorming/scripts/start-server.sh",
	"skills/brainstorming/scripts/stop-server.sh",
	"skills/executing-plans/scripts/task-done",
	"skills/executing-plans/scripts/task-start",
	"skills/subagent-driven-development/scripts/review-package",
	"skills/subagent-driven-development/scripts/sdd-repo",
	"skills/subagent-driven-development/scripts/sdd-workspace",
	"skills/subagent-driven-development/scripts/task-brief",
	"skills/systematic-debugging/find-polluter.sh",
	"skills/writing-skills/render-graphs.js",
]);
