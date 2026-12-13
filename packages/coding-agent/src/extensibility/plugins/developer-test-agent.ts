/**
 * Bundled Developer Test Agent registration.
 *
 * The source tree lives in `vendor/developer-test-agent`; compiled and npm
 * artifacts expose it through the shared bundled-workflow root. The agent
 * prompt itself is a static src asset (npm ships `src`, not `vendor`).
 *
 * Registration is manual-only: one hidden namespace-root skill makes
 * `skill://bundled-developer-test-agent/<stage>/<relative>` resolve through the
 * ordinary skill protocol, and the five stage skills stay individually
 * addressable for explicit invocation.
 */
import * as path from "node:path";
import { registerProvider } from "../../capability";
import { type Skill, skillCapability } from "../../capability/skill";
import type { LoadContext, LoadResult } from "../../capability/types";
import { scanSkillsFromDir } from "../../discovery/helpers";
import developerTestAgentMd from "../../prompts/agents/developer-test-agent.md" with { type: "text" };
import { getBundledWorkflowRoot } from "../../spec-driven/bundled-workflows";

export { developerTestAgentMd };

/** Namespace used by bundled stage skills and `skill://` resource URLs. */
export const BUNDLED_DEVELOPER_TEST_NAMESPACE = "bundled-developer-test-agent";

const PROVIDER_ID = "developer-test-agent";

export async function loadDeveloperTestSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	let root: string;
	try {
		root = await getBundledWorkflowRoot("developer-test-agent", ctx.agentDir);
	} catch (error) {
		return {
			items: [],
			warnings: [
				`Failed to resolve bundled developer-test-agent resources: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}

	const result = await scanSkillsFromDir(ctx, {
		dir: path.join(root, "skills"),
		providerId: PROVIDER_ID,
		level: "project",
		includeSelf: true,
		origin: BUNDLED_DEVELOPER_TEST_NAMESPACE,
		pluginName: BUNDLED_DEVELOPER_TEST_NAMESPACE,
	});
	return { ...result, items: result.items.map(skill => ({ ...skill, containRoot: root })) };
}

registerProvider<Skill>(skillCapability.id, {
	id: PROVIDER_ID,
	displayName: "Developer Test Agent",
	description: "Manual-only bundled unit-test skills",
	priority: 1,
	load: loadDeveloperTestSkills,
});
