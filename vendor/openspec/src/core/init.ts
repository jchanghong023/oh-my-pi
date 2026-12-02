/**
 * Init Command
 *
 * Creates the project planning structure and configuration.
 */

import path from 'path';
import chalk from 'chalk';
import ora from 'ora';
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
import { PALETTE } from './styles/palette.js';

function formatLanguageContext(language: string): string {
  return [
    `Language: ${language}`,
    `All artifacts must be written in ${language}.`,
    'Keep OpenSpec structural headings and SHALL/MUST keywords in English.',
  ].join('\n');
}

const PROGRESS_SPINNER = {
  interval: 80,
  frames: ['░░░', '▒░░', '▒▒░', '▒▒▒', '▓▒▒', '▓▓▒', '▓▓▓', '▒▓▓'],
};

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

export class InitCommand {
  private readonly language?: string;

  constructor(options: InitCommandOptions = {}) {
    this.language = normalizeLanguage(options.language);
  }

  async execute(targetPath: string): Promise<void> {
    const projectPath = FileSystemUtils.canonicalizeExistingPath(targetPath);
    const openspecPath = path.join(projectPath, OPENSPEC_ROOT_DIR);
    validateProjectConfig(projectPath);

    const extendMode = await FileSystemUtils.directoryExists(openspecPath);
    if (!(await FileSystemUtils.ensureWritePermissions(projectPath))) {
      throw new Error(`Insufficient permissions to write to ${projectPath}`);
    }
    await this.assertLanguageCanBeApplied(projectPath);

    const spinner = extendMode ? undefined : this.startSpinner('Creating OpenSpec structure...');
    await createDirectoryStructure(projectPath);
    spinner?.stopAndPersist({
      symbol: PALETTE.white('▌'),
      text: PALETTE.white('OpenSpec structure created'),
    });

    const configStatus = await this.createConfig(projectPath);
    this.#displaySuccessMessage(projectPath, configStatus);
  }

  private async assertLanguageCanBeApplied(projectPath: string): Promise<void> {
    if (!this.language) return;

    if (!resolveConfigFilePath(projectPath)) {
      const configPath = path.join(projectPath, OPENSPEC_CONFIG_YAML);
      try {
        FileSystemUtils.assertProjectArtifactPath(projectPath, configPath);
      } catch (error) {
        const reason = error instanceof Error ? `: ${error.message}` : '';
        throw new Error(`Cannot create openspec/config.yaml for --language${reason}`);
      }
      if (!(await FileSystemUtils.canWriteFile(configPath))) {
        throw new Error(
          'Cannot create openspec/config.yaml for --language: the destination is not writable.'
        );
      }
      return;
    }

    const existingContext = readProjectConfig(projectPath)?.context;
    if (existingContext?.includes(formatLanguageContext(this.language))) return;

    throw new Error(
      '--language does not overwrite an existing OpenSpec config. ' +
      'Add the language instruction to its context field instead.'
    );
  }

  private async createConfig(projectPath: string): Promise<'created' | 'exists' | 'skipped'> {
    if (resolveConfigFilePath(projectPath)) return 'exists';

    try {
      return await createConfigFile(projectPath, this.language) ? 'created' : 'exists';
    } catch (error) {
      if (this.language) {
        const reason = error instanceof Error ? `: ${error.message}` : '';
        throw new Error(`Failed to create openspec/config.yaml for --language${reason}`);
      }
      return 'skipped';
    }
  }

  #displaySuccessMessage(
    projectPath: string,
    configStatus: 'created' | 'exists' | 'skipped'
  ): void {
    console.log();
    console.log(chalk.bold('OpenSpec Setup Complete'));
    if (configStatus === 'created') {
      console.log(`Config: openspec/config.yaml (schema: ${DEFAULT_OPENSPEC_SCHEMA})`);
    } else if (configStatus === 'exists') {
      const configPath = resolveConfigFilePath(projectPath) ?? path.join(projectPath, OPENSPEC_CONFIG_YAML);
      const configName = FileSystemUtils.toPosixPath(path.relative(projectPath, configPath));
      console.log(`Config: ${configName} (exists)`);
    } else {
      console.log(chalk.dim(`Config: skipped (non-interactive mode)`));
    }
    console.log();
  }

  private startSpinner(text: string) {
    return ora({
      text,
      stream: process.stdout,
      color: 'gray',
      spinner: PROGRESS_SPINNER,
    }).start();
  }
}
