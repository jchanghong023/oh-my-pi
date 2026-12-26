/**
 * Instructions Command
 *
 * Generates enriched instructions for creating artifacts or applying tasks.
 * Includes both artifact instructions and apply instructions.
 */

import path from 'path';
import * as fs from 'fs';
import {
  generateInstructions,
  loadChangeContext,
  resolveArtifactOutputs,
  resolveSchema,
  TemplateLoadError,
  type ArtifactInstructions,
  type ChangeContext,
} from '../../core/artifact-graph/index.js';
import { isSpecsArtifactPath } from '../../core/artifact-graph/outputs.js';
import { describeInstructionsCall } from '../../core/change-status-policy.js';
import { OpenSpecError } from '../../core/errors.js';
import { getChangeDir } from '../../core/planning-home.js';
import {
  toPlanningHome,
  toRootOutput,
  type ResolvedOpenSpecRoot,
  type RootOutput,
} from '../../core/root-selection.js';
import { loadOperationLifecycle } from '../../core/lifecycle.js';
import { loadOperationInputs, readProjectConfig, type ProjectConfig } from '../../core/project-config.js';
import {
  validateChangeExists,
  validateSchemaExists,
  type ApplyInstructions,
  type ArchiveInstructions,
  type CreateInstructions,
  type TaskItem,
} from './shared.js';
import { parseLocatedTaskLines, type ParsedTask } from '../../utils/task-progress.js';
import { METADATA_FILENAME } from '../../utils/change-metadata.js';
import { findUnreadDeltaFiles } from '../../utils/spec-discovery.js';

interface RootedInstructions {
  root: RootOutput;
  warnings?: string[];
}

function readInstructionConfig(root: ResolvedOpenSpecRoot) {
  if (root.projectConfig !== undefined) {
    return { projectConfig: root.projectConfig, warnings: root.configWarnings };
  }
  const warnings: string[] = [];
  const projectConfig = readProjectConfig(root.path, (warning) => warnings.push(warning));
  return { projectConfig, warnings };
}

function withInstructionRoot<T extends object>(
  root: ResolvedOpenSpecRoot,
  configWarnings: string[] | undefined,
  instructions: T & { warnings?: string[] }
): T & RootedInstructions {
  const warnings = configWarnings?.length
    ? [...configWarnings, ...(instructions.warnings ?? [])]
    : instructions.warnings;
  return { ...instructions, root: toRootOutput(root), ...(warnings?.length ? { warnings } : {}) };
}

async function loadInstructionChange(root: ResolvedOpenSpecRoot, change?: string, schema?: string) {
  const changeName = await validateChangeExists(change, root.path, root.changesDir);
  if (schema) validateSchemaExists(schema, root.path);
  const { projectConfig, warnings } = readInstructionConfig(root);
  const planningHome = toPlanningHome(root);
  const context = loadChangeContext(root.path, changeName, schema, {
    changeDir: getChangeDir(planningHome, changeName),
    planningHome,
    projectConfig,
  });
  return { context, projectConfig, warnings };
}

// -----------------------------------------------------------------------------
// Artifact Instructions Command
// -----------------------------------------------------------------------------

export async function loadArtifactInstructions(
  root: ResolvedOpenSpecRoot,
  artifact?: string,
  change?: string,
  schema?: string
): Promise<ArtifactInstructions & RootedInstructions> {
  const { context, projectConfig, warnings } = await loadInstructionChange(root, change, schema);
  if (!artifact || !context.graph.getArtifact(artifact)) {
    const validIds = context.graph.getAllArtifacts().map((item) => item.id).join(', ');
    const problem = artifact
      ? `Artifact '${artifact}' not found in schema '${context.schemaName}'.`
      : "Missing required field 'artifact'.";
    throw new OpenSpecError(
      `${problem} Valid artifacts: ${validIds}`,
      artifact ? 'artifact_not_found' : 'missing_artifact',
      { target: 'artifact' }
    );
  }

  try {
    return withInstructionRoot(root, warnings, generateInstructions(context, artifact, root.path, { projectConfig }));
  } catch (error) {
    if (error instanceof TemplateLoadError) {
      throw new OpenSpecError(error.message, 'artifact_template_error', { target: error.templatePath });
    }
    throw error;
  }
}

interface LocatedTask extends ParsedTask {
  sourcePath: string;
  line: number;
}

/** Adds one-based source locations to parsed tasks without changing task parsing. */
function parseLocatedTasks(content: string, sourcePath: string): LocatedTask[] {
  return parseLocatedTaskLines(content).map((task) => ({ ...task, sourcePath }));
}

/**
 * Turns parsed task lines into the listed task items.
 *
 * A checkbox with no text after it is left out of the list: this is work for an
 * agent to act on and tick off, and a bare `- [ ]` gives it nothing to match.
 * It still counts toward progress, which is taken from every parsed line, so
 * this list can be shorter than the totals beside it but never disagrees with
 * the change list or archive about how much work is left. An empty list is also
 * what puts apply in its "nothing to work on" state, so a file of nothing but
 * text-less checkboxes asks to be rewritten instead of being called done.
 */
function toTaskItems(parsed: LocatedTask[]): TaskItem[] {
  const tasks: TaskItem[] = [];

  for (const task of parsed) {
    if (task.description.length === 0) continue;
    tasks.push({
      id: `${tasks.length + 1}`,
      description: task.description,
      done: task.done,
      sourcePath: task.sourcePath,
      line: task.line,
    });
  }

  return tasks;
}

/**
 * Describe how to read the schema instructions before writing an artifact.
 */
function describeArtifactRemedy(
  changeName: string,
  artifactId?: string,
  options: { many?: boolean } = {}
): string {
  const target = artifactId ?? '<artifact>';
  const subject = options.many ? 'each artifact' : 'the artifact';
  const status = JSON.stringify({ action: 'status', change: changeName });
  return `Before creating ${subject}, call ${describeInstructionsCall(target, changeName)}. ` +
    `Use the openspec tool with ${status} to see what is left.`;
}

/**
 * Finds the artifact a schema path is generated by, so a remedy can name it.
 */
function findArtifactIdFor(
  schema: { artifacts: { id: string; generates: string }[] },
  generates: string
): string | undefined {
  return schema.artifacts.find((artifact) => artifact.generates === generates)?.id;
}

/**
 * Everything still to build before apply can run, in build order.
 *
 * Apply blocks on the schema's `apply.requires` alone, so its own list stops at
 * the first hop: a change with only a proposal is told "Missing artifacts:
 * tasks" while the specs `tasks` depends on are missing too. An agent that
 * takes that literally writes the tracking file straight from the proposal and
 * skips the artifacts in between - the failure reported in #834 and #869.
 * Walking `requires` names the whole chain, the same set and order
 * change status already reports, without changing what apply blocks on.
 */
function collectMissingPrerequisites(input: {
  requiredArtifactIds: string[];
  schema: { artifacts: { id: string; requires: string[] }[] };
  buildOrder: string[];
  completed: Set<string>;
}): string[] {
  const { requiredArtifactIds, schema, buildOrder, completed } = input;
  const byId = new Map(schema.artifacts.map((artifact) => [artifact.id, artifact]));
  const missing = new Set<string>();
  const queue = [...requiredArtifactIds];
  const seen = new Set<string>(queue);

  while (queue.length > 0) {
    const id = queue.shift() as string;
    const artifact = byId.get(id);
    if (!artifact) continue;
    if (!completed.has(id)) missing.add(id);
    for (const dependency of artifact.requires) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      queue.push(dependency);
    }
  }

  const order = new Map(buildOrder.map((id, index) => [id, index]));
  return [...missing].sort(
    (a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)
  );
}

/**
 * Warnings apply reports alongside its instruction.
 *
 * Apply gates on the schema's `apply.requires` only, so a change whose tasks
 * file was written ahead of its specs reads as ready even though no delta spec
 * exists - a state change validation rejects. Blocking here would be a
 * policy change; naming the gap is not, and it is what keeps apply from being
 * the one surface that green-lights a change every other surface flags.
 *
 * Only reported once apply is past its own gate: for a change that has not
 * reached tasks yet, the missing specs are the next step rather than a warning.
 * Schemas that declare no spec-producing artifact carry `skip_specs` from
 * creation, so this never fires on them.
 *
 * A delta file the merge path never reads (specs/<capability>.md, a note
 * beside spec.md) still satisfies the specs glob, so it reads as written here
 * while validate rejects it and archive would drop it. Each one is named.
 */
async function collectApplyWarnings(input: {
  state: ApplyInstructions['state'];
  schema: { artifacts: { id: string; generates: string }[] };
  changeDir: string;
  changeName: string;
  contextFiles: Record<string, string[]>;
  skippedArtifacts?: Set<string>;
}): Promise<string[]> {
  const { state, schema, changeDir, changeName, contextFiles, skippedArtifacts } = input;
  if (state === 'blocked') return [];

  const specArtifacts = schema.artifacts.filter((artifact) =>
    isSpecsArtifactPath(artifact.generates)
  );
  if (specArtifacts.length === 0) return [];
  if (specArtifacts.some((artifact) => skippedArtifacts?.has(artifact.id))) return [];
  const warnings = (await findUnreadDeltaFiles(path.join(changeDir, 'specs'))).map(
    (file) =>
      `specs/${file.path} is not a capability's spec.md, so validation rejects it and spec sync does not read it. ` +
      `Move its requirements into specs/${file.expected}.`
  );
  if (specArtifacts.some((artifact) => contextFiles[artifact.id]?.length)) return warnings;

  const metadataPath = path.join(changeDir, METADATA_FILENAME);
  // Name the artifact this schema declares. With several candidates the
  // consumer needs to pick the applicable ID instead of being given a guess.
  const specTarget = specArtifacts.length === 1 ? specArtifacts[0].id : '<artifact-id>';
  return [
    ...warnings,
    `This change has no delta specs and does not declare \`skip_specs: true\`, so validation fails on it. ` +
      `Write the delta specs before implementing (see ${describeInstructionsCall(specTarget, changeName)}), ` +
      `or add \`skip_specs: true\` to ${metadataPath} if this change changes no specified behavior.`,
  ];
}

/**
 * Generates apply instructions for implementing tasks from a change.
 * Schema-aware: reads apply phase configuration from schema to determine
 * required artifacts, tracking file, and instruction.
 */
async function generateApplyInstructions(
  context: ChangeContext,
  projectConfig: ProjectConfig | null
): Promise<ApplyInstructions> {
  const { changeDir, changeName, projectRoot } = context;

  // Get the full schema to access the apply phase configuration
  const schema = resolveSchema(context.schemaName, projectRoot);
  const applyConfig = schema.apply;

  // Determine required artifacts and tracking file from schema
  // Fallback: if no apply block, require all artifacts
  const requiredArtifactIds = applyConfig?.requires ?? schema.artifacts.map((a) => a.id);
  const tracksFile = applyConfig?.tracks ?? null;
  const schemaInstruction = applyConfig?.instruction ?? null;
  const operationInputs = loadOperationInputs(projectConfig, 'apply');

  // Check which required artifacts are missing. Artifacts the change skips
  // via skip_specs count as present - their files must not exist, and
  // status already reports them complete, so apply cannot block on them.
  const missingArtifacts = requiredArtifactIds.filter(
    (id) => context.graph.getArtifact(id) && !context.completed.has(id)
  );

  // Everything still to build, not just the first hop apply blocks on.
  const missingPrerequisites = collectMissingPrerequisites({
    requiredArtifactIds: [...requiredArtifactIds],
    schema,
    buildOrder: context.graph.getBuildOrder(),
    completed: context.completed,
  });

  // Build context files from all existing artifacts in schema
  const contextFiles: Record<string, string[]> = Object.create(null);
  for (const artifact of schema.artifacts) {
    const outputs = resolveArtifactOutputs(changeDir, artifact.generates);
    if (outputs.length > 0) {
      contextFiles[artifact.id] = outputs;
    }
  }

  // Parse every concrete file matched by apply.tracks. A tracking path may be
  // a glob owned by an artifact with any ID, so treating it as one literal
  // path loses task evidence for valid custom schemas.
  const parsedTasks: LocatedTask[] = [];
  const unavailableTrackingFiles: Array<{ path: string; reason: string }> = [];
  let tracksFileExists = false;
  if (tracksFile) {
    const tracksPaths = resolveArtifactOutputs(changeDir, tracksFile);
    tracksFileExists = tracksPaths.length > 0;
    for (const tracksPath of tracksPaths) {
      try {
        const tasksContent = await fs.promises.readFile(tracksPath, 'utf-8');
        parsedTasks.push(...parseLocatedTasks(tasksContent, tracksPath));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const message = error instanceof Error ? error.message : String(error);
        unavailableTrackingFiles.push({
          path: tracksPath,
          reason: code && !message.includes(code) ? `${code}: ${message}` : message,
        });
      }
    }
  }
  const tasks = toTaskItems(parsedTasks);

  // Calculate progress over every checkbox in the file, listed or not, so these
  // numbers match the change list and archive's incomplete-task check.
  const total = parsedTasks.length;
  const complete = parsedTasks.filter((task) => task.done).length;
  const remaining = total - complete;

  // Determine state and instruction
  let state: ApplyInstructions['state'];
  let instruction: string;

  if (missingArtifacts.length > 0) {
    state = 'blocked';
    const chain =
      missingPrerequisites.length > missingArtifacts.length
        ? `\nNot created yet, in build order: ${missingPrerequisites.join(', ')}.` +
          ` Build the ones this change needs before applying - the schema says which are conditional.`
        : '';
    instruction =
      `Cannot apply this change yet. Missing artifacts: ${missingArtifacts.join(', ')}.${chain}` +
      `\n${describeArtifactRemedy(
        changeName,
        // Only name one when one is left: the first of several would be the
        // schema's conditional artifact as often as not.
        missingPrerequisites.length === 1 ? missingPrerequisites[0] : undefined,
        { many: missingPrerequisites.length > 1 }
      )}`;
  } else if (tracksFile && !tracksFileExists) {
    // Tracking file configured but doesn't exist yet
    const tracksFilename = path.basename(tracksFile);
    state = 'blocked';
    instruction =
      `The ${tracksFilename} file is missing and must be created.` +
      `\n${describeArtifactRemedy(changeName, findArtifactIdFor(schema, tracksFile))}`;
  } else if (tracksFile && unavailableTrackingFiles.length > 0 && tasks.length === 0) {
    state = 'blocked';
    instruction = 'No readable task descriptions are available.';
  } else if (tracksFile && tracksFileExists && tasks.length === 0) {
    // Tracking file exists but lists nothing an agent can work on: either no
    // checkboxes at all, or only checkboxes with no text after them.
    const tracksFilename = path.basename(tracksFile);
    state = 'blocked';
    instruction =
      `The ${tracksFilename} file exists but contains no tasks to work on.` +
      `\nAdd tasks to ${tracksFilename}, or rebuild it: ${describeArtifactRemedy(changeName, findArtifactIdFor(schema, tracksFile))}`;
  } else if (
    tracksFile &&
    unavailableTrackingFiles.length === 0 &&
    remaining === 0 &&
    total > 0
  ) {
    state = 'all_done';
    instruction = 'All tracked tasks are complete.\nReview or verify the change as appropriate before archiving.';
  } else if (!tracksFile) {
    // No tracking file configured in schema - ready to apply
    state = 'ready';
    instruction = schemaInstruction?.trim() ?? 'All required artifacts complete. Proceed with implementation.';
  } else {
    state = 'ready';
    instruction = schemaInstruction?.trim() ?? 'Read context files, work through pending tasks, mark complete as you go.\nPause if you hit blockers or need clarification.';
  }

  if (unavailableTrackingFiles.length > 0) {
    const unavailableDetails = unavailableTrackingFiles
      .map((file) => `- ${file.path}: ${file.reason}`)
      .join('\n');
    instruction += `\nTask completion is not verified because tracking evidence was unavailable:\n${unavailableDetails}`;
  }

  const warnings = [
    ...(context.warnings ?? []),
    ...(await collectApplyWarnings({
      state,
      schema,
      changeDir,
      changeName,
      contextFiles,
      skippedArtifacts: context.skippedArtifacts,
    })),
  ];

  return {
    changeName,
    changeDir,
    schemaName: context.schemaName,
    contextFiles,
    progress: { total, complete, remaining },
    tasks,
    taskTrackingConfigured: tracksFile !== null,
    ...(unavailableTrackingFiles.length > 0 ? { unavailableTrackingFiles } : {}),
    state,
    missingArtifacts: missingArtifacts.length > 0 ? missingArtifacts : undefined,
    ...(missingPrerequisites.length > 0 ? { missingPrerequisites } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    instruction,
    ...operationInputs,
  };
}

export async function loadApplyInstructions(
  root: ResolvedOpenSpecRoot,
  change?: string,
  schema?: string
): Promise<ApplyInstructions & RootedInstructions> {
  const { context, projectConfig, warnings } = await loadInstructionChange(root, change, schema);
  return withInstructionRoot(root, warnings, {
    ...(await generateApplyInstructions(context, projectConfig)),
    ...loadOperationLifecycle(root, 'apply'),
  });
}

export async function loadArchiveInstructions(
  root: ResolvedOpenSpecRoot,
  change?: string
): Promise<ArchiveInstructions & RootedInstructions> {
  const changeName = await validateChangeExists(change, root.path, root.changesDir);
  const { projectConfig, warnings } = readInstructionConfig(root);
  return withInstructionRoot(root, warnings, {
    changeName,
    ...loadOperationInputs(projectConfig, 'archive'),
    ...loadOperationLifecycle(root, 'archive'),
  });
}

export function loadCreateInstructions(root: ResolvedOpenSpecRoot): CreateInstructions & RootedInstructions {
  const { projectConfig, warnings } = readInstructionConfig(root);
  const context = projectConfig?.context;
  return withInstructionRoot(root, warnings, {
    ...(context?.trim() ? { context } : {}),
    ...loadOperationLifecycle(root, 'create'),
  });
}
