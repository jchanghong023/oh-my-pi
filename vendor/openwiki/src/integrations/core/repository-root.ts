import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createNativeVcs } from "../../compat/native-vcs.js";
import { HostIntegrationError } from "./errors.js";

const vcs = createNativeVcs();

/** Canonicalizes any directory in a worktree to its real Git root. */
export async function canonicalizeRepositoryRoot(
  candidate: string,
): Promise<string> {
  try {
    return await realpath(await vcs.repositoryRoot(path.resolve(candidate)));
  } catch (error) {
    throw new HostIntegrationError(
      "invalid_input",
      error instanceof Error && error.message
        ? error.message
        : "The target must be inside a supported Git worktree.",
    );
  }
}

/**
 * Resolves an absolute path to its canonical Git worktree root.
 *
 * The lifecycle boundary deliberately refuses the filesystem root and the
 * current user's home directory. This prevents a globally installed host
 * integration from treating an ambiguous agent launch directory as a wiki
 * repository. Repository discovery uses OMP's in-process Git binding; no
 * external `git` program is required.
 *
 * @param candidate - Absolute directory supplied by the host skill.
 * @returns Canonical absolute Git worktree root.
 */
export async function resolveRepositoryRoot(
  candidate: string,
): Promise<string> {
  const directory = await resolveExistingDirectory(candidate);
  let repositoryRoot: string;
  try {
    repositoryRoot = await vcs.repositoryRoot(directory);
  } catch (error) {
    throw new HostIntegrationError(
      "invalid_input",
      error instanceof Error && error.message
        ? error.message
        : "Unable to resolve the repository root without external Git.",
    );
  }
  await assertSafeRepositoryRoot(repositoryRoot);
  return repositoryRoot;
}

/**
 * Canonicalizes an existing directory without exposing its path in errors.
 *
 * @param candidate - Absolute directory supplied by the host skill.
 * @returns Canonical absolute existing directory.
 */
async function resolveExistingDirectory(candidate: string): Promise<string> {
  if (!path.isAbsolute(candidate)) {
    throw new HostIntegrationError(
      "invalid_input",
      "The repository root must be an absolute directory path.",
    );
  }

  try {
    const canonical = await realpath(candidate);
    const stats = await lstat(canonical);
    if (!stats.isDirectory()) {
      throw new HostIntegrationError(
        "invalid_input",
        "The repository root must be a directory.",
      );
    }
    return canonical;
  } catch (error) {
    if (error instanceof HostIntegrationError) throw error;
    throw new HostIntegrationError(
      "invalid_input",
      "The repository root must be an existing directory.",
    );
  }
}

/**
 * Rejects roots that are too broad for implicit host-driven documentation.
 *
 * @param repositoryRoot - Canonical Git worktree root.
 */
async function assertSafeRepositoryRoot(
  repositoryRoot: string,
): Promise<void> {
  const canonical = await realpath(repositoryRoot);
  const home = await realpath(os.homedir()).catch(() => path.resolve(os.homedir()));

  if (canonical === path.parse(canonical).root || canonical === home) {
    throw new HostIntegrationError(
      "invalid_input",
      "Refusing to use the filesystem root or home directory as an OpenWiki repository.",
    );
  }
}
