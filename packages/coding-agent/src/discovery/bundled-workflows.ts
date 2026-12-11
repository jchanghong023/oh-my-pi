/**
 * Bundled OpenSpec and Superpowers Skills Provider
 *
 * The resource roots are prepared by `spec-driven/bundled-workflows` (the
 * vendored package in a checkout, a materialized cache directory in a compiled
 * artifact). Discovery only scans `<root>/skills`, so `/skill:<name>` and
 * `skill://` behave exactly like ordinary filesystem skills. Prompt visibility
 * is controlled by each skill's frontmatter.
 *
 * Registered at the lowest skill priority so any authored user or project
 * skill with the same name overrides the bundled copy.
 */
import * as path from "node:path";
import { registerProvider } from "../capability";
import { type Skill, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import { BUNDLED_WORKFLOW_DISCOVERY_NAMES } from "../spec-driven/bundled-workflow-inventory";
import { getBundledWorkflowRoot } from "../spec-driven/bundled-workflows";
import { scanSkillsFromDir } from "./helpers";

export const BUNDLED_WORKFLOW_PROVIDER = "bundled-workflows";

const DISPLAY_NAME = "Bundled Workflows";
const DESCRIPTION = "Bundled OpenSpec and Superpowers skills";
// Lowest priority: any authored user/project skill with the same name wins.
const PRIORITY = 1;

export { BUNDLED_WORKFLOW_DISCOVERY_NAMES };

type BundledWorkflow = (typeof BUNDLED_WORKFLOW_DISCOVERY_NAMES)[number];

async function loadWorkflowSkills(ctx: LoadContext, workflow: BundledWorkflow): Promise<LoadResult<Skill>> {
	let root: string;
	try {
		root = await getBundledWorkflowRoot(workflow, ctx.agentDir);
	} catch (error) {
		// A missing resource root is isolated to this workflow: the other bundled
		// workflow and every ordinary discovery provider still load.
		return {
			items: [],
			warnings: [
				`Failed to resolve bundled ${workflow} skills: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}

	const result = await scanSkillsFromDir(ctx, {
		dir: path.join(root, "skills"),
		providerId: BUNDLED_WORKFLOW_PROVIDER,
		level: "project",
		origin: `bundled-${workflow}`,
		pluginName: workflow,
	});
	// Resources are bundled content: keep `skill://` reads inside the prepared root.
	return { ...result, items: result.items.map(skill => ({ ...skill, containRoot: root })) };
}

export async function loadBundledWorkflowSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	const results = await Promise.all(
		BUNDLED_WORKFLOW_DISCOVERY_NAMES.map(workflow => loadWorkflowSkills(ctx, workflow)),
	);
	return {
		items: results.flatMap(result => result.items),
		warnings: results.flatMap(result => result.warnings ?? []),
	};
}

registerProvider<Skill>(skillCapability.id, {
	id: BUNDLED_WORKFLOW_PROVIDER,
	displayName: DISPLAY_NAME,
	description: DESCRIPTION,
	priority: PRIORITY,
	load: loadBundledWorkflowSkills,
});
