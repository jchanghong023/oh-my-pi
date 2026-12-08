/**
 * Bundled OpenWiki Skill Provider
 *
 * The skill body is adapted from `langchain-ai/openwiki@2fa8776fdb2e96a8d0b7f7b2fb3f38306ee5af39`,
 * `integrations/openwiki/SKILL.md`, for OMP's manual `/skill:openwiki` entry and scoped Eval bridge.
 * Pinned-source vendor code, licenses and viewer assets are owned by the OpenWiki core provider.
 *
 * The markdown is embedded (`with { type: "text" }`) and materialized under the agent cache on
 * first discovery, so compiled standalone builds carry it without a source tree. It is registered
 * at the lowest skill priority: any authored user/project skill with the same name overrides it.
 * `hide`/`disable-model-invocation` keep its description and body out of the default model context.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@oh-my-pi/pi-utils";
import { registerProvider } from "../capability";
import { type Skill, type SkillFrontmatter, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import { BUNDLED_OPENWIKI_PROVIDER, OPENWIKI_SKILL_NAME } from "../openwiki/activation";
import openWikiSkill from "../prompts/skills/openwiki/SKILL.md" with { type: "text" };
import { writeFileAtomically } from "../utils/atomic-file";
import { createSourceMeta } from "./helpers";

export { BUNDLED_OPENWIKI_PROVIDER };

const DISPLAY_NAME = "OpenWiki";
const DESCRIPTION = "Manually invoked repository Wiki skill";
const PRIORITY = 1;
const RESOURCE_VERSION = new Bun.CryptoHasher("sha256").update(openWikiSkill).digest("hex").slice(0, 16);

export function getBundledOpenWikiResourceRoot(agentDir: string = getAgentDir()): string {
	return path.resolve(agentDir, "cache", "openwiki-skill", RESOURCE_VERSION);
}

const preparations = new Map<string, Promise<string>>();

function prepareResources(root: string): Promise<string> {
	let prepared = preparations.get(root);
	if (!prepared) {
		prepared = (async () => {
			const target = path.join(root, OPENWIKI_SKILL_NAME, "SKILL.md");
			const marker = path.join(root, ".complete");
			if (
				(await Bun.file(marker)
					.text()
					.catch(() => undefined)) === RESOURCE_VERSION
			)
				return root;
			await fs.mkdir(path.dirname(target), { recursive: true });
			await writeFileAtomically(target, openWikiSkill, 0o644);
			await writeFileAtomically(marker, RESOURCE_VERSION, 0o644);
			return root;
		})().catch(error => {
			preparations.delete(root);
			throw error;
		});
		preparations.set(root, prepared);
	}
	return prepared;
}

function buildSkill(root: string): Skill {
	const filePath = path.join(root, OPENWIKI_SKILL_NAME, "SKILL.md");
	const { frontmatter, body } = parseFrontmatter(openWikiSkill, { source: filePath });
	return {
		name: OPENWIKI_SKILL_NAME,
		path: filePath,
		content: body,
		frontmatter: frontmatter as SkillFrontmatter,
		containRoot: root,
		level: "project",
		_source: createSourceMeta(BUNDLED_OPENWIKI_PROVIDER, filePath, "project", "bundled-openwiki", "openwiki"),
	};
}

export async function loadBundledOpenWikiSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	const root = getBundledOpenWikiResourceRoot(ctx.agentDir ?? getAgentDir());
	try {
		await prepareResources(root);
		return { items: [buildSkill(root)] };
	} catch (error) {
		return {
			items: [],
			warnings: [
				`Failed to prepare bundled OpenWiki skill at ${root}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}
}

registerProvider<Skill>(skillCapability.id, {
	id: BUNDLED_OPENWIKI_PROVIDER,
	displayName: DISPLAY_NAME,
	description: DESCRIPTION,
	priority: PRIORITY,
	load: loadBundledOpenWikiSkills,
});
