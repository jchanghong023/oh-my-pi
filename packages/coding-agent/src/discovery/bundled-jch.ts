/**
 * Bundled Skills Provider
 *
 * Ships bundled skills as embedded markdown (`with { type: "text" }`), so a
 * compiled binary carries them without the source tree. The instruction files
 * and the documents `jch-codebase-design` links relatively are materialized
 * under the agent cache on first discovery; `/skill:<name>` and `skill://` then
 * read them through the ordinary filesystem skill paths.
 *
 * Registered at the lowest skill priority so any authored user or project
 * skill with the same name overrides the bundled copy. `jch-grill-me`,
 * `jch-run-csh-serial`, `jch-web-api`, and `openwiki` are manual-only via
 * their frontmatter; `jch-codebase-design` is listed to agents and subagents.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@oh-my-pi/pi-utils";
import { registerProvider } from "../capability";
import { type Skill, type SkillFrontmatter, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import webApiSkill from "../prompts/skills/jch-web-api/SKILL.md" with { type: "text" };
import openWikiSkill from "../prompts/skills/openwiki/SKILL.md" with { type: "text" };
import codebaseDesignDesignItTwice from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/DESIGN-IT-TWICE.md" with { type: "text" };
import codebaseDesignDeepening from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/DEEPENING.md" with { type: "text" };
import codebaseDesignLicense from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/LICENSE" with { type: "text" };
import codebaseDesignSkill from "../spec-driven/vendor/resources/jch/skills/jch-codebase-design/SKILL.md" with { type: "text" };
import grillMeSkill from "../spec-driven/vendor/resources/jch/skills/jch-grill-me/SKILL.md" with { type: "text" };
import runCshSerialSkill from "../spec-driven/vendor/resources/jch/skills/jch-run-csh-serial/SKILL.md" with { type: "text" };
import { writeFileAtomically } from "../utils/atomic-file";
import { createSourceMeta } from "./helpers";

export const BUNDLED_JCH_SKILL_PROVIDER = "bundled-jch";

const DISPLAY_NAME = "JCH Skills";
const DESCRIPTION =
	"Bundled JCH design interview, deep-module design, serial C Shell execution, web API analysis, and OpenWiki skills";
// Lowest priority: any authored user/project skill with the same name wins.
const PRIORITY = 1;

interface BundledJchResource {
	/** Path relative to the materialized resource root, using `/` separators. */
	readonly path: string;
	readonly content: string;
}

interface BundledJchSkill {
	readonly name: string;
	readonly directory: string;
	readonly markdown: string;
	readonly resources: readonly BundledJchResource[];
}

const SKILLS: readonly BundledJchSkill[] = [
	{
		name: "jch-grill-me",
		directory: "jch-grill-me",
		markdown: grillMeSkill,
		resources: [{ path: "jch-grill-me/SKILL.md", content: grillMeSkill }],
	},
	{
		name: "jch-codebase-design",
		directory: "jch-codebase-design",
		markdown: codebaseDesignSkill,
		resources: [
			{ path: "jch-codebase-design/SKILL.md", content: codebaseDesignSkill },
			{ path: "jch-codebase-design/DEEPENING.md", content: codebaseDesignDeepening },
			{ path: "jch-codebase-design/DESIGN-IT-TWICE.md", content: codebaseDesignDesignItTwice },
			{ path: "jch-codebase-design/LICENSE", content: codebaseDesignLicense },
		],
	},
	{
		name: "jch-run-csh-serial",
		directory: "jch-run-csh-serial",
		markdown: runCshSerialSkill,
		resources: [{ path: "jch-run-csh-serial/SKILL.md", content: runCshSerialSkill }],
	},
	{
		name: "jch-web-api",
		directory: "jch-web-api",
		markdown: webApiSkill,
		resources: [{ path: "jch-web-api/SKILL.md", content: webApiSkill }],
	},
	{
		name: "openwiki",
		directory: "openwiki",
		markdown: openWikiSkill,
		resources: [{ path: "openwiki/SKILL.md", content: openWikiSkill }],
	},
];

/** Content digest versions the cache: changed embedded text lands in a fresh directory. */
const RESOURCE_VERSION = new Bun.CryptoHasher("sha256")
	.update(SKILLS.flatMap(skill => skill.resources.map(resource => `${resource.path}\n${resource.content}`)).join("\n"))
	.digest("hex")
	.slice(0, 16);

/** Directory holding the materialized JCH skill files for this build. */
export function getBundledJchResourceRoot(agentDir: string = getAgentDir()): string {
	return path.resolve(agentDir, "cache", "jch-skills", RESOURCE_VERSION);
}

const preparations = new Map<string, Promise<string>>();

/** Materialize the embedded skill files once per root. */
function prepareResources(root: string): Promise<string> {
	let prepared = preparations.get(root);
	if (!prepared) {
		prepared = writeResources(root).catch(error => {
			preparations.delete(root);
			throw error;
		});
		preparations.set(root, prepared);
	}
	return prepared;
}

/** Cheap self-heal check: every embedded resource file still exists. */
async function allResourcesPresent(root: string): Promise<boolean> {
	for (const skill of SKILLS) {
		for (const resource of skill.resources) {
			try {
				if (!(await fs.stat(path.join(root, ...resource.path.split("/")))).isFile()) return false;
			} catch {
				return false;
			}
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
	for (const skill of SKILLS) {
		for (const resource of skill.resources) {
			const target = path.join(root, ...resource.path.split("/"));
			await fs.mkdir(path.dirname(target), { recursive: true });
			// Publish each resource through a staged sibling so a concurrent first
			// run or `skill://` read never observes a partially written file.
			await writeFileAtomically(target, resource.content, 0o644);
		}
	}
	await writeFileAtomically(marker, RESOURCE_VERSION, 0o644);
	return root;
}

function buildSkill(root: string, entry: BundledJchSkill): Skill {
	const filePath = path.join(root, entry.directory, "SKILL.md");
	const { frontmatter, body } = parseFrontmatter(entry.markdown, { source: filePath });
	return {
		name: entry.name,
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
	const root = getBundledJchResourceRoot(ctx.agentDir ?? getAgentDir());
	try {
		await prepareResources(root);
		return { items: SKILLS.map(entry => buildSkill(root, entry)) };
	} catch (error) {
		return {
			items: [],
			warnings: [
				`Failed to prepare bundled JCH skills at ${root}: ${error instanceof Error ? error.message : String(error)}`,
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
