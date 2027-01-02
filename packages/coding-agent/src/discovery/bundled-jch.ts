/**
 * Bundled Skills Provider
 *
 * Ships bundled skills as embedded markdown (`with { type: "text" }`), so a
 * compiled binary carries them without the source tree. The instruction files
 * and the documents `jch-codebase-design` links relatively are materialized
 * under the agent cache on first discovery; `/skill:<name>` and `skill://` then
 * read them through the ordinary filesystem skill paths.
 *
 * Manual-only skills opt out of model invocation via frontmatter.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentCacheSubdir, getAgentDir, parseFrontmatter } from "@oh-my-pi/pi-utils";
import { withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { registerProvider } from "../capability";
import { type Skill, type SkillFrontmatter, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import contextExperiment from "../prompts/skills/jch-context/experiment.md" with { type: "text" };
import extractContext from "../prompts/skills/jch-context/extract.sh" with { type: "text" };
import firstTurnFilter from "../prompts/skills/jch-context/first-turn.jq" with { type: "text" };
import contextReview from "../prompts/skills/jch-context/review.md" with { type: "text" };
import contextSkill from "../prompts/skills/jch-context/SKILL.md" with { type: "text" };
import reviewDecideSkill from "../prompts/skills/jch-review-decide/SKILL.md" with { type: "text" };
import webApiSkill from "../prompts/skills/jch-web-api/SKILL.md" with { type: "text" };
import codebaseDesignDesignItTwice from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/DESIGN-IT-TWICE.md" with { type: "text" };
import codebaseDesignDeepening from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/DEEPENING.md" with { type: "text" };
import codebaseDesignLicense from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/LICENSE" with { type: "text" };
import codebaseDesignSkill from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/SKILL.md" with { type: "text" };
import fushuSkill from "../spec-driven/vendor/resources/jch/skills/jch-fushu/SKILL.md" with { type: "text" };
import grillMeSkill from "../spec-driven/vendor/resources/jch/skills/jch-grill-me/SKILL.md" with { type: "text" };
import runCshSerialSkill from "../spec-driven/vendor/resources/jch/skills/jch-run-csh-serial/SKILL.md" with { type: "text" };
import { writeFileAtomically } from "../utils/atomic-file";
import { createSourceMeta } from "./helpers";

export const BUNDLED_JCH_SKILL_PROVIDER = "bundled-jch";

const DISPLAY_NAME = "JCH Skills";
const DESCRIPTION =
	"Bundled JCH requirement restatement, interviews, context review, review decisions, module design, serial C Shell execution, and web API analysis";
const PRIORITY = 1;

const SKILLS = Object.entries({
	"jch-fushu": { "SKILL.md": fushuSkill },
	"jch-grill-me": { "SKILL.md": grillMeSkill },
	"jch-codebase-design": {
		"SKILL.md": codebaseDesignSkill,
		"DEEPENING.md": codebaseDesignDeepening,
		"DESIGN-IT-TWICE.md": codebaseDesignDesignItTwice,
		LICENSE: codebaseDesignLicense,
	},
	"jch-context": {
		"SKILL.md": contextSkill,
		"review.md": contextReview,
		"experiment.md": contextExperiment,
		"extract.sh": extractContext,
		"first-turn.jq": firstTurnFilter,
	},
	"jch-review-decide": { "SKILL.md": reviewDecideSkill },
	"jch-run-csh-serial": { "SKILL.md": runCshSerialSkill },
	"jch-web-api": { "SKILL.md": webApiSkill },
});

const RESOURCES = SKILLS.flatMap(([name, files]) =>
	Object.entries(files).map(([file, content]) => ({ path: `${name}/${file}`, content })),
);

/** Content digest versions the cache: changed embedded text lands in a fresh directory. */
const RESOURCE_VERSION = new Bun.CryptoHasher("sha256")
	.update(RESOURCES.map(resource => `${resource.path}\n${resource.content}`).join("\n"))
	.digest("hex")
	.slice(0, 16);

/** Directory holding the materialized JCH skill files for this build. */
export function getBundledJchResourceRoot(agentDir: string = getAgentDir()): string {
	const subdir = path.join("jch-skills", RESOURCE_VERSION);
	return agentDir === getAgentDir() ? getAgentCacheSubdir(subdir) : path.resolve(agentDir, "cache", subdir);
}

const preparations = new Map<string, Promise<string>>();

/** Share concurrent preparation, but recheck the cache on later discoveries. */
function prepareResources(root: string): Promise<string> {
	let prepared = preparations.get(root);
	if (!prepared) {
		prepared = withCacheFallback(root, writeResources).finally(() => {
			preparations.delete(root);
		});
		preparations.set(root, prepared);
	}
	return prepared;
}

/** Cheap self-heal check: every embedded resource file still exists. */
async function allResourcesPresent(root: string): Promise<boolean> {
	for (const resource of RESOURCES) {
		try {
			if (!(await fs.stat(path.join(root, resource.path))).isFile()) return false;
		} catch {
			return false;
		}
	}
	return true;
}

async function writeResources(root: string): Promise<string> {
	const marker = path.join(root, ".complete");
	if (
		(await Bun.file(marker)
			.text()
			.catch(() => undefined)) === RESOURCE_VERSION &&
		(await allResourcesPresent(root))
	)
		return root;
	await fs.mkdir(root, { recursive: true });
	for (const resource of RESOURCES) {
		const target = path.join(root, resource.path);
		await fs.mkdir(path.dirname(target), { recursive: true });
		// Publish each resource through a staged sibling so a concurrent first
		// run or `skill://` read never observes a partially written file.
		await writeFileAtomically(target, resource.content, 0o644);
	}
	await writeFileAtomically(marker, RESOURCE_VERSION, 0o644);
	return root;
}

function buildSkill(root: string, name: string, markdown: string): Skill {
	const filePath = path.join(root, name, "SKILL.md");
	const { frontmatter, body } = parseFrontmatter(markdown, { source: filePath });
	return {
		name,
		path: filePath,
		content: body,
		frontmatter: frontmatter as SkillFrontmatter,
		containRoot: root,
		level: "project",
		_source: createSourceMeta(
			BUNDLED_JCH_SKILL_PROVIDER,
			filePath,
			"project",
			`bundled-${BUNDLED_JCH_SKILL_PROVIDER}`,
			"jch",
		),
	};
}

export async function loadBundledJchSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	const requestedRoot = getBundledJchResourceRoot(ctx.agentDir);
	try {
		const root = await prepareResources(requestedRoot);
		return { items: SKILLS.map(([name, files]) => buildSkill(root, name, files["SKILL.md"])) };
	} catch (error) {
		return {
			items: [],
			warnings: [
				`Failed to prepare bundled JCH skills at ${requestedRoot}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}
}

registerProvider<Skill>(skillCapability.id, {
	id: BUNDLED_JCH_SKILL_PROVIDER,
	displayName: DISPLAY_NAME,
	description: DESCRIPTION,
	priority: PRIORITY,
	load: loadBundledJchSkills,
});
