/**
 * Bundled OpenSpec Skills Provider
 *
 * The resource root is prepared by `spec-driven/bundled-workflows` (the
 * vendored package in a checkout, a materialized cache directory in a compiled
 * artifact). Discovery only scans `<root>/skills`, so `/skill:<name>` and
 * `skill://` behave exactly like ordinary filesystem skills. Prompt visibility
 * is controlled by each skill's frontmatter.
 */
import * as path from "node:path";
import { registerProvider } from "../capability";
import { type Skill, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import { getBundledOpenSpecRoot } from "../spec-driven/bundled-workflows";
import { scanSkillsFromDir } from "./helpers";

export const BUNDLED_WORKFLOW_PROVIDER = "bundled-workflows";

const DISPLAY_NAME = "Bundled Workflows";
const DESCRIPTION = "Bundled OpenSpec skills";
const PRIORITY = 1;

async function loadBundledOpenSpecSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	let root: string;
	try {
		root = await getBundledOpenSpecRoot(ctx.agentDir);
	} catch (error) {
		return {
			items: [],
			warnings: [
				`Failed to resolve bundled openspec skills: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}

	const result = await scanSkillsFromDir(ctx, {
		dir: path.join(root, "skills"),
		providerId: BUNDLED_WORKFLOW_PROVIDER,
		level: "project",
		origin: "bundled-openspec",
		pluginName: "openspec",
	});
	// Resources are bundled content: keep `skill://` reads inside the prepared root.
	return { ...result, items: result.items.map(skill => ({ ...skill, containRoot: root })) };
}

registerProvider<Skill>(skillCapability.id, {
	id: BUNDLED_WORKFLOW_PROVIDER,
	displayName: DISPLAY_NAME,
	description: DESCRIPTION,
	priority: PRIORITY,
	load: loadBundledOpenSpecSkills,
});
