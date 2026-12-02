import { makeOpenSpecDiagnostic, type OpenSpecDiagnostic } from '../../core/errors.js';
import {
  lifecycleHookProblem,
  readLifecycleConfigForRoot,
  resolveLifecycleActions,
  toLifecycleError,
  type LifecycleActionItem,
} from '../../core/lifecycle.js';
import { toRootOutput, type ResolvedOpenSpecRoot, type RootOutput } from '../../core/root-selection.js';
import {
  loadApplyInstructions,
  loadArchiveInstructions,
  loadArtifactInstructions,
  loadCreateInstructions,
} from './instructions.js';

export async function getOpenSpecInstructions(
  root: ResolvedOpenSpecRoot,
  artifact: string,
  change?: string
) {
  switch (artifact) {
    case 'create':
      // With a change, a custom schema can name an artifact "create".
      return change === undefined
        ? loadCreateInstructions(root)
        : loadArtifactInstructions(root, artifact, change);
    case 'apply':
      return loadApplyInstructions(root, change);
    case 'archive':
      return loadArchiveInstructions(root, change);
    default:
      return loadArtifactInstructions(root, artifact, change);
  }
}

export type OpenSpecLifecycleResult = { root: RootOutput; hook: string } & (
  | { actions: LifecycleActionItem[] }
  | { error: OpenSpecDiagnostic; status: OpenSpecDiagnostic[] }
);

export function getOpenSpecLifecycle(root: ResolvedOpenSpecRoot, hook: string): OpenSpecLifecycleResult {
  const output = { root: toRootOutput(root), hook };
  const problem = lifecycleHookProblem(hook);
  if (problem) {
    const error = makeOpenSpecDiagnostic('error', 'invalid_lifecycle_hook', problem, {
      target: 'hook',
      fix: 'Use a built-in hook such as change.apply.before, or a custom hook such as custom.security-review.completed.',
    });
    return { ...output, error, status: [error] };
  }

  const read = readLifecycleConfigForRoot(root);
  if (read.status === 'invalid') {
    const { message, issues, fix } = toLifecycleError(read);
    const diagnostic = (issue: string) =>
      makeOpenSpecDiagnostic('error', 'invalid_lifecycle_config', issue, { target: read.filePath, fix });
    return { ...output, error: diagnostic(message), status: issues.map(diagnostic) };
  }
  return { ...output, actions: read.status === 'ok' ? resolveLifecycleActions(read.config, hook) : [] };
}

