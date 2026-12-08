/**
 * OMP replacement for upstream `ensureCodeModeRepoSetup`.
 *
 * Upstream writes managed blocks into AGENTS.md/CLAUDE.md and may create a
 * scheduled GitHub workflow. OMP deliberately performs neither side effect:
 * generated state stays inside `openwiki/`, and the user manages project
 * instructions and schedules separately.
 */
export async function ensureCodeModeRepoSetup(): Promise<void> {
  return Promise.resolve();
}
