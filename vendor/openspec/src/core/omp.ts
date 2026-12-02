import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OpenSpecRequest } from '../../../../packages/coding-agent/src/spec-driven/openspec-request.js';
import { getOpenSpecInstructions, getOpenSpecLifecycle } from '../commands/workflow/omp-instructions.js';
import { getAvailableChanges, validateChangeExists } from '../commands/workflow/shared.js';
import { METADATA_FILENAME, resolveSchemaForChange } from '../utils/change-metadata.js';
import { createChange, validateChangeName } from '../utils/change-utils.js';
import { FileSystemUtils } from '../utils/file-system.js';
import { describeNestedChange, findNestedChanges } from '../utils/nested-change.js';
import { discoverSpecFiles } from '../utils/spec-discovery.js';
import { assertSpecFileWithin } from '../utils/spec-path-containment.js';
import type { SchemaGlobCache } from '../utils/task-progress.js';
import { archiveOpenSpecChange } from './archive.js';
import { formatChangeStatus, loadChangeContext } from './artifact-graph/instruction-loader.js';
import { resolveArtifactOutputs, resolveConcreteArtifactOutput } from './artifact-graph/outputs.js';
import { getProjectSchemasDir, getSchemaDir, getUserSchemasDir, listSchemasWithInfo, resolveSchema } from './artifact-graph/resolver.js';
import { OpenSpecError, makeOpenSpecDiagnostic, type OpenSpecDiagnostic } from './errors.js';
import { folderStyleNameProblem } from './id.js';
import { initOpenSpecProject } from './init.js';
import { readLifecycleConfigForRoot } from './lifecycle.js';
import { getChangeListInfo, getSpecRequirementCount, type ChangeListInfo } from './list.js';
import { OPENSPEC_CONFIG_YAML, OPENSPEC_CONFIG_YML, inspectOpenSpecRoot } from './openspec-root.js';
import { ChangeParser } from './parsers/change-parser.js';
import { MarkdownParser } from './parsers/markdown-parser.js';
import { readConfigParseError, resolveConfigFilePath } from './project-config.js';
import { resolveOpenSpecRoot, toPlanningHome, toRootOutput, type ResolvedOpenSpecRoot, type RootOutput } from './root-selection.js';
import { Validator } from './validation/validator.js';
import type { ValidationIssue } from './validation/types.js';
import { assembleWorkingSet } from './working-set.js';

export type { OpenSpecRequest };
export { setPackageSchemasDir } from './artifact-graph/resolver.js';

export interface OpenSpecFailure {
  error: OpenSpecDiagnostic;
  root?: RootOutput;
}

function diagnosticFromError(error: unknown, code: string): OpenSpecDiagnostic {
  if (error instanceof OpenSpecError) return error.diagnostic;
  return makeOpenSpecDiagnostic('error', code, error instanceof Error ? error.message : String(error));
}

function configDiagnostics(root: ResolvedOpenSpecRoot): OpenSpecDiagnostic[] {
  return (root.configWarnings ?? []).map((message) =>
    makeOpenSpecDiagnostic('warning', 'project_config_warning', message, { target: 'openspec.config' })
  );
}

async function changePath(root: ResolvedOpenSpecRoot, change: string): Promise<string> {
  if (change.includes(':') || (process.platform === 'win32' && /[. ]$/u.test(change))) {
    throw new OpenSpecError(`Invalid change name '${change}'.`, 'invalid_change', { target: 'change' });
  }
  await validateChangeExists(change, root.path, root.changesDir);
  return path.join(root.changesDir, change);
}

function loadStatus(root: ResolvedOpenSpecRoot, change: string, changeDir: string) {
  return formatChangeStatus(loadChangeContext(root.path, change, undefined, {
    changeDir,
    planningHome: toPlanningHome(root),
    projectConfig: root.projectConfig,
  }));
}

async function getStatus(root: ResolvedOpenSpecRoot, change?: string) {
  if (change !== undefined) return loadStatus(root, change, await changePath(root, change));

  const names = (await getAvailableChanges(root.path, root.changesDir)).sort((a, b) => a.localeCompare(b));
  const changes = [];
  for (const name of names) {
    try {
      changes.push(loadStatus(root, name, await changePath(root, name)));
    } catch (error) {
      changes.push({ changeName: name, status: [diagnosticFromError(error, 'change_error')] });
    }
  }
  return { changes, ...(changes.length === 0 ? { message: 'No active changes.' } : {}) };
}

async function createNewChange(root: ResolvedOpenSpecRoot, change: string, schema?: string) {
  const validation = validateChangeName(change);
  if (!validation.valid || change === 'archive') {
    throw new OpenSpecError(validation.error ?? "'archive' is reserved for archived changes", 'invalid_change_name', { target: 'change' });
  }
  // createChange may complete the standard directory structure of an already
  // selected root. Check each location it could write before letting it do so.
  for (const target of [root.changesDir, root.specsDir, root.archiveDir,
    path.join(root.path, OPENSPEC_CONFIG_YAML), path.join(root.path, OPENSPEC_CONFIG_YML)]) {
    FileSystemUtils.assertPathWithin(root.path, target);
  }
  const result = await createChange(root.path, change, {
    schema: schema ?? root.projectConfig?.schema ?? root.defaultSchema,
    defaultSchema: root.defaultSchema,
    changesDir: root.changesDir,
  });
  return {
    change: { id: change, path: result.changeDir, metadataPath: path.join(result.changeDir, METADATA_FILENAME), schema: result.schema },
    changeRoot: result.changeDir,
    planningHome: toPlanningHome(root),
  };
}

type ChangeListEntry =
  | (Omit<ChangeListInfo, 'lastModified'> & { lastModified: string; nested?: string[] })
  | { name: string; error: OpenSpecDiagnostic };
async function listChanges(root: ResolvedOpenSpecRoot) {
  const names = await getAvailableChanges(root.path, root.changesDir);
  const nested = await findNestedChanges(root.changesDir, names);
  const nestedByName = new Map(nested.map((finding) => [finding.name, finding]));
  const schemaCache: SchemaGlobCache = new Map();
  const changes: ChangeListEntry[] = [];
  for (const name of names) {
    const finding = nestedByName.get(name);
    try {
      const info = await getChangeListInfo(root.changesDir, name, root.path, schemaCache);
      changes.push({
        ...info,
        lastModified: info.lastModified.toISOString(),
        ...(finding ? { nested: finding.nested } : {}),
      });
    } catch (error) {
      changes.push({ name, error: diagnosticFromError(error, 'change_error') });
    }
  }
  const mtime = (item: ChangeListEntry) => 'lastModified' in item ? item.lastModified : '';
  changes.sort((a, b) => mtime(b).localeCompare(mtime(a)) || a.name.localeCompare(b.name));
  return { changes, ...(nested.length > 0 ? { warnings: nested.map((finding) => ({
    code: 'nested_change_directory', name: finding.name, nested: finding.nested, message: describeNestedChange(finding),
  })) } : {}) };
}

async function retirementPath(root: ResolvedOpenSpecRoot, specFile: string): Promise<string | undefined> {
  try {
    FileSystemUtils.assertPathWithin(root.path, specFile);
    if (!(await fs.lstat(path.dirname(root.specsDir))).isDirectory() ||
        !(await fs.lstat(root.specsDir)).isDirectory()) return undefined;
    FileSystemUtils.assertPathWithin(root.specsDir, specFile);
    if ((await fs.lstat(specFile)).isFile()) return specFile;
  } catch {
    // A linked/read-only discovery entry is still useful for inspection, but
    // cannot be handed to a workflow as a verified target for removal.
  }
  return undefined;
}

async function listSpecs(root: ResolvedOpenSpecRoot) {
  const specs = [];
  for (const spec of await discoverSpecFiles(root.specsDir)) {
    try {
      const requirementCount = await getSpecRequirementCount(spec);
      specs.push({ id: spec.id, requirementCount, retirementPath: await retirementPath(root, spec.specFile) });
    } catch (error) {
      specs.push({ id: spec.id, requirementCount: 0, error: diagnosticFromError(error, 'spec_error') });
    }
  }
  return { specs };
}

function specPath(root: ResolvedOpenSpecRoot, id: string): string {
  for (const segment of id.split('/')) {
    const problem = folderStyleNameProblem(segment, 'Spec id');
    if (problem || segment.startsWith('.') || /[:\0]/u.test(segment) ||
        (process.platform === 'win32' && /[. ]$/u.test(segment))) {
      throw new OpenSpecError(problem ?? `Invalid spec id '${id}'.`, 'invalid_item', { target: 'spec.id' });
    }
  }
  const file = path.join(root.specsDir, id, 'spec.md');
  assertSpecFileWithin(root.specsDir, file);
  return file;
}

async function showSpec(root: ResolvedOpenSpecRoot, id: string, overview?: boolean) {
  const file = specPath(root, id);
  const markdown = await fs.readFile(file, 'utf8');
  const spec = new MarkdownParser(markdown).parseSpec(id);
  return overview ? { ...spec, requirements: spec.requirements.map(({ name, text }) => ({ name, text, scenarios: [] })) }
    : { ...spec, path: file, markdown };
}

async function showChange(root: ResolvedOpenSpecRoot, id: string) {
  const changeDir = await changePath(root, id);
  const schemaName = resolveSchemaForChange(changeDir, undefined, root.path, { projectConfig: root.projectConfig });
  const proposal = resolveSchema(schemaName, root.path).artifacts.find((entry) => entry.id === 'proposal');
  const proposalPath = proposal && resolveArtifactOutputs(changeDir, proposal.generates)[0];
  if (!proposalPath) return { ...loadStatus(root, id, changeDir), id, title: id };

  const markdown = await fs.readFile(proposalPath, 'utf8');
  const parsed = await new ChangeParser(markdown, changeDir).parseChangeWithDeltas(id);
  const heading = markdown.match(/^#\s+(?:Change:\s+)?(.+)$/im)?.[1].trim();
  const title = heading && heading.toLowerCase() !== 'proposal' ? heading : id;
  return { id, title, deltaCount: parsed.deltas.length, deltas: parsed.deltas, markdown, changeRoot: changeDir, schemaName };
}

type ItemKind = 'change' | 'spec' | 'config';
interface ValidationItem {
  id: string;
  type: ItemKind;
  valid: boolean;
  issues: ValidationIssue[];
}

async function validateItem(root: ResolvedOpenSpecRoot, validator: Validator, kind: 'change' | 'spec', id: string): Promise<ValidationItem> {
  const report = kind === 'change'
    ? await validator.validateChangeDeltaSpecs(await changePath(root, id), { mainSpecsDir: root.specsDir, projectRoot: root.path })
    : await validator.validateSpec(specPath(root, id));
  return { id, type: kind, valid: report.valid, issues: report.issues };
}

async function validate(root: ResolvedOpenSpecRoot, kind: 'change' | 'spec' | 'all', id?: string, strict?: boolean) {
  const validator = new Validator(strict);
  const items: ValidationItem[] = [];
  if (id !== undefined) {
    if (kind === 'all') throw new OpenSpecError('An id cannot be supplied when validating all items.', 'invalid_item', { target: 'validate.id' });
    items.push(await validateItem(root, validator, kind, id));
  } else {
    const collect = async (type: 'change' | 'spec', ids: string[]) => {
      for (const name of ids) {
        try {
          items.push(await validateItem(root, validator, type, name));
        } catch (error) {
          items.push({ id: name, type, valid: false, issues: [{ level: 'ERROR', path: 'file', message: diagnosticFromError(error, 'validate_error').message }] });
        }
      }
    };
    if (kind !== 'spec') await collect('change', await getAvailableChanges(root.path, root.changesDir));
    if (kind !== 'change') await collect('spec', (await discoverSpecFiles(root.specsDir)).map((spec) => spec.id));
    items.sort((a, b) => a.id.localeCompare(b.id));
    if (kind === 'all') {
      const parseError = readConfigParseError(root.path);
      if (parseError) {
        items.push({ id: 'project-config', type: 'config', valid: false, issues: [{ level: 'ERROR', path: parseError.filePath, message: parseError.message }] });
      } else {
        const lifecycle = readLifecycleConfigForRoot(root);
        if (lifecycle.status !== 'unconfigured') {
          items.push({ id: 'lifecycle', type: 'config', valid: lifecycle.status === 'ok', issues: lifecycle.status === 'invalid'
            ? lifecycle.issues.map((message) => ({ level: 'ERROR', path: 'lifecycle', message })) : [] });
        }
      }
    }
  }
  return { items };
}

function templates(root: ResolvedOpenSpecRoot) {
  const schemaName = root.projectConfig?.schema ?? root.defaultSchema;
  const schemaDir = getSchemaDir(schemaName, root.path);
  if (!schemaDir) throw new OpenSpecError(`Unknown schema '${schemaName}'.`, 'unknown_schema', { target: 'schema' });
  const schema = resolveSchema(schemaName, root.path);
  const source = path.dirname(schemaDir) === getProjectSchemasDir(root.path) ? 'project'
    : path.dirname(schemaDir) === getUserSchemasDir() ? 'user' : 'package';
  const templatesDir = path.join(schemaDir, 'templates');
  FileSystemUtils.assertPathWithin(schemaDir, templatesDir);
  return { schemaName, templates: Object.fromEntries(schema.artifacts.map((artifact) => {
    const templatePath = path.join(templatesDir, artifact.template);
    FileSystemUtils.assertPathWithin(templatesDir, templatePath);
    return [artifact.id, { path: FileSystemUtils.canonicalizeExistingPath(templatePath), source }];
  })) };
}

async function artifactPath(root: ResolvedOpenSpecRoot, change: string, artifactId: string, relativePath: string) {
  const changeDir = await changePath(root, change);
  const schema = resolveSchemaForChange(changeDir, undefined, root.path, { projectConfig: root.projectConfig });
  const artifact = resolveSchema(schema, root.path).artifacts.find((entry) => entry.id === artifactId);
  if (!artifact) throw new OpenSpecError(`Artifact '${artifactId}' not found in schema '${schema}'.`, 'unknown_artifact', { target: 'artifact' });
  return resolveConcreteArtifactOutput(changeDir, artifact.generates, relativePath);
}

async function runWithRoot(root: ResolvedOpenSpecRoot, request: Exclude<OpenSpecRequest, { action: 'init' }>) {
  const rootOutput = toRootOutput(root);
  switch (request.action) {
    case 'context': {
      const inspection = await inspectOpenSpecRoot(root.path);
      return assembleWorkingSet({ root, status: [...inspection.diagnostics, ...configDiagnostics(root)] });
    }
    case 'doctor': {
      const inspection = await inspectOpenSpecRoot(root.path);
      return {
        root: { ...rootOutput, healthy: inspection.healthy, status: [...inspection.diagnostics, ...configDiagnostics(root)] },
        configPath: resolveConfigFilePath(root.path) ?? path.join(root.path, OPENSPEC_CONFIG_YAML),
      };
    }
    case 'schemas':
      return { root: rootOutput, schemas: listSchemasWithInfo(root.path) };
    case 'templates':
      return { root: rootOutput, ...templates(root) };
    case 'new_change':
      return { root: rootOutput, ...await createNewChange(root, request.change, request.schema) };
    case 'list':
      return { root: rootOutput, ...(request.kind === 'changes' ? await listChanges(root) : await listSpecs(root)) };
    case 'show':
      return { root: rootOutput, ...(request.kind === 'change' ? await showChange(root, request.id) : await showSpec(root, request.id, request.overview)) };
    case 'status':
      return { root: rootOutput, ...await getStatus(root, request.change) };
    case 'validate':
      return { root: rootOutput, ...await validate(root, request.kind, request.id, request.strict) };
    case 'instructions':
      return getOpenSpecInstructions(root, request.artifact, request.change);
    case 'lifecycle':
      return getOpenSpecLifecycle(root, request.hook);
    case 'archive':
      return { root: rootOutput, ...await archiveOpenSpecChange(root, request.change, request.preview) };
    case 'artifact_path':
      return artifactPath(root, request.change, request.artifact, request.path);
  }
}

type OpenSpecInitResult = { root: RootOutput; configPath: string; changed: boolean };
export type OpenSpecResult = Awaited<ReturnType<typeof runWithRoot>> | OpenSpecInitResult | OpenSpecFailure;

export async function runOpenSpec(cwd: string, request: OpenSpecRequest): Promise<OpenSpecResult> {
  let root: ResolvedOpenSpecRoot | undefined;
  try {
    if (request.action === 'init') {
      const { projectPath, configPath, changed } = await initOpenSpecProject(cwd, { language: 'Simplified Chinese' });
      return { root: { path: projectPath, source: 'nearest' }, configPath, changed };
    }
    root = await resolveOpenSpecRoot({ startPath: cwd, allowImplicitRoot: false, includeProjectConfig: true });
    return await runWithRoot(root, request);
  } catch (error) {
    return { error: diagnosticFromError(error, `${request.action}_failed`), ...(root ? { root: toRootOutput(root) } : {}) };
  }
}
