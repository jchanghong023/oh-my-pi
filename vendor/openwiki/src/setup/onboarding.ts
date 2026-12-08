import { readFile } from "node:fs/promises";
import path from "node:path";
import { OPEN_WIKI_DIR } from "../config/constants.js";
import { isFileNotFoundError } from "../platform/fs-errors.js";

/**
 * OMP-owned replacement for upstream onboarding configuration.
 *
 * Upstream reads a global OpenWiki home directory and connector credentials.
 * OMP has no separate OpenWiki install, so the only repository-scoped input
 * retained is `openwiki/INSTRUCTIONS.md`; no home directory is created and no
 * connector settings are read.
 */
export interface OpenWikiOnboardingConfig {
  sourceInstances: readonly unknown[];
  sources: Readonly<Record<string, unknown>>;
  version: 1;
  wikiGoal?: string;
}

export function createEmptyOnboardingConfig(): OpenWikiOnboardingConfig {
  return { sourceInstances: [], sources: {}, version: 1 };
}

export async function readOpenWikiOnboardingConfig(): Promise<OpenWikiOnboardingConfig> {
  return createEmptyOnboardingConfig();
}

export const REPOSITORY_INSTRUCTIONS_FILE = "INSTRUCTIONS.md";

export function getRepositoryWikiInstructionsPath(repoRoot: string): string {
  return path.join(repoRoot, OPEN_WIKI_DIR, REPOSITORY_INSTRUCTIONS_FILE);
}

export async function readRepositoryWikiInstructions(
  repoRoot: string,
): Promise<string | undefined> {
  try {
    const content = (
      await readFile(getRepositoryWikiInstructionsPath(repoRoot), "utf8")
    ).trim();
    return content.length > 0 ? content : undefined;
  } catch (error) {
    if (isFileNotFoundError(error)) return undefined;
    throw error;
  }
}
