/**
 * Init Command
 *
 * Creates the project planning structure and configuration.
 */

import { promises as fs } from 'fs';
import { FileSystemUtils } from '../utils/file-system.js';
import { serializeConfig } from './config-prompts.js';
import { isNodeErrorCode } from './file-state.js';
import { findRepoPlanningRootSync } from './planning-home.js';
import {
  ANCHORED_OPENSPEC_DIRS,
  DEFAULT_OPENSPEC_SCHEMA,
  OPENSPEC_ARCHIVE_DIR,
  OPENSPEC_CHANGES_DIR,
  OPENSPEC_CONFIG_YAML,
  OPENSPEC_CONFIG_YML,
  OPENSPEC_ROOT_DIR,
  OPENSPEC_SPECS_DIR,
  ensureDirectoryAnchor,
  type CreatedPathLedgerEntry,
} from './openspec-root.js';
import { MAX_CONTEXT_SIZE, readProjectConfig, resolveConfigFilePath } from './project-config.js';

function formatLanguageContext(language: string): string {
  return [
    `Language: ${language}`,
    `All artifacts must be written in ${language}.`,
    'Keep OpenSpec structural headings and SHALL/MUST keywords in English.',
  ].join('\n');
}

type InitCommandOptions = {
  language?: string;
};

function normalizeLanguage(language: string | undefined): string | undefined {
  if (language === undefined) return undefined;

  const normalized = language.trim();
  if (!normalized) {
    throw new Error('The --language option requires a non-empty value.');
  }
  if (/\p{Cc}|\p{Bidi_Control}|[\u200B\u2028\u2029\uFEFF]/u.test(normalized)) {
    throw new Error(
      'The --language option must be a single line without control or invisible formatting characters.'
    );
  }
  const serializedContext = `${formatLanguageContext(normalized)}\n`;
  if (Buffer.byteLength(serializedContext, 'utf8') > MAX_CONTEXT_SIZE) {
    throw new Error(
      `The --language option is too long for OpenSpec's ${MAX_CONTEXT_SIZE / 1024}KB project context limit.`
    );
  }
  return normalized;
}

function validateProjectConfig(projectPath: string): void {
  // Validate unsupported project fields before creating any planning material.
  readProjectConfig(projectPath);
  const guardRoot = findRepoPlanningRootSync(projectPath);
  if (guardRoot && guardRoot !== projectPath) {
    readProjectConfig(guardRoot);
  }
}

async function createDirectoryStructure(projectPath: string): Promise<boolean> {
  let changed = false;
  for (const relativeDir of [OPENSPEC_ROOT_DIR, OPENSPEC_SPECS_DIR, OPENSPEC_CHANGES_DIR, OPENSPEC_ARCHIVE_DIR]) {
    const dir = FileSystemUtils.resolveProjectArtifactPath(projectPath, relativeDir);
    if (await fs.mkdir(dir, { recursive: true })) changed = true;
  }

  const anchors: CreatedPathLedgerEntry[] = [];
  for (const relativeDir of ANCHORED_OPENSPEC_DIRS) {
    await ensureDirectoryAnchor(projectPath, relativeDir, anchors);
  }
  return changed || anchors.length > 0;
}

async function createConfigFile(projectPath: string, language?: string): Promise<boolean> {
  const configPath = FileSystemUtils.resolveProjectArtifactPath(projectPath, OPENSPEC_CONFIG_YAML);
  try {
    const content = serializeConfig({
      schema: DEFAULT_OPENSPEC_SCHEMA,
      context: language ? formatLanguageContext(language) : undefined,
    });
    await fs.writeFile(configPath, content, { encoding: 'utf-8', flag: 'wx' });
    return true;
  } catch (error) {
    if (!isNodeErrorCode(error, 'EEXIST') || !(await fs.stat(configPath)).isFile()) throw error;
    return false;
  }
}

/** Initialize a project without terminal output or replacing its config. */
export async function initOpenSpecProject(
  targetPath: string,
  options: InitCommandOptions = {},
): Promise<{ projectPath: string; configPath: string; changed: boolean }> {
  const language = normalizeLanguage(options.language);
  const projectPath = FileSystemUtils.canonicalizeExistingPath(targetPath);
  // Guard both filenames before reading the existing config.
  const yamlPath = FileSystemUtils.resolveProjectArtifactPath(projectPath, OPENSPEC_CONFIG_YAML);
  FileSystemUtils.resolveProjectArtifactPath(projectPath, OPENSPEC_CONFIG_YML);
  validateProjectConfig(projectPath);

  const existingConfigPath = resolveConfigFilePath(projectPath);
  if (existingConfigPath && !(await fs.stat(existingConfigPath)).isFile()) {
    throw new Error(`OpenSpec config path is not a file: ${existingConfigPath}`);
  }
  const directoriesCreated = await createDirectoryStructure(projectPath);
  const configCreated = !existingConfigPath && await createConfigFile(projectPath, language);
  return {
    projectPath,
    configPath: existingConfigPath ?? yamlPath,
    changed: directoriesCreated || configCreated,
  };
}
