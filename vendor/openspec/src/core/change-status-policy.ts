import type { PlanningHome } from './planning-home.js';

export interface PlanningHomeSummary {
  kind: 'repo';
  root: string;
  changesDir: string;
  defaultSchema: string;
}

export interface ActionContext {
  mode: 'repo-local';
  sourceOfTruth: 'repo';
  planningArtifacts: string[];
  allowedEditRoots: string[];
  constraints: string[];
}

export interface ChangeStatusPolicyArtifact {
  id: string;
  status: 'done' | 'skipped' | 'ready' | 'blocked';
}

export interface ChangeNextStepsInput {
  changeName: string;
  artifactStatuses: ChangeStatusPolicyArtifact[];
  allArtifactsComplete: boolean;
}

export interface ActionContextInput {
  projectRoot: string;
  artifactIds: string[];
}

export function summarizePlanningHome(
  planningHome: PlanningHome | undefined
): PlanningHomeSummary | undefined {
  if (!planningHome) {
    return undefined;
  }

  return {
    kind: planningHome.kind,
    root: planningHome.root,
    changesDir: planningHome.changesDir,
    defaultSchema: planningHome.defaultSchema,
  };
}

export function buildActionContext(input: ActionContextInput): ActionContext {
  return {
    mode: 'repo-local',
    sourceOfTruth: 'repo',
    planningArtifacts: input.artifactIds,
    allowedEditRoots: [input.projectRoot],
    constraints: ['Repo-local change artifacts and implementation edits are scoped to this project.'],
  };
}

/**
 * The next tool invocation and its explanation derive from the same input.
 * `sentence` is the published `nextSteps` text.
 */
export interface ChangeNextStep {
  /** Display form for the structured tool call. */
  command: string;
  /** Sentence form carried by the JSON `nextSteps` array. */
  sentence: string;
}

export function resolveNextStep(input: ChangeNextStepsInput): ChangeNextStep | undefined {
  const readyArtifact = input.artifactStatuses.find((artifact) => artifact.status === 'ready');

  if (readyArtifact) {
    const command = describeInstructionsCall(readyArtifact.id, input.changeName);
    return { command, sentence: `Call ${command} before writing that artifact.` };
  }

  if (input.allArtifactsComplete) {
    const command = describeInstructionsCall('apply', input.changeName);
    return {
      command,
      sentence: `All planning artifacts are complete. Call ${command} to inspect implementation progress.`,
    };
  }

  return undefined;
}

export function describeInstructionsCall(artifact: string, change: string): string {
  return `the openspec tool with ${JSON.stringify({ action: 'instructions', artifact, change })}`;
}

export function buildNextSteps(input: ChangeNextStepsInput): string[] {
  const step = resolveNextStep(input);
  return step ? [step.sentence] : [];
}
