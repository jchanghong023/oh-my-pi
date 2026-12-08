import { open, realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isReadableGitCommit } from "../../agent/utils.js";
import { OpenWikiIgnore } from "../../agent/openwiki-ignore.js";
import { createNativeVcs } from "../../compat/native-vcs.js";
import {
  readRepositoryRunState,
  repositoryRunStatePath,
} from "../../generation/run-state.js";
import { HostIntegrationError } from "./errors.js";

const vcs = createNativeVcs();
const CanonicalString = z.string().trim().min(1);
const SOURCE_PATH_LIMIT = 500;
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_SOURCE_FILE_BYTES = 1024 * 1024;

export const SourcePathsInput = z
  .object({
    root: CanonicalString.describe("Absolute Git repository root."),
    paths: z.array(CanonicalString.max(512)).max(64).optional(),
    limit: z.number().int().min(1).max(SOURCE_PATH_LIMIT).optional(),
  })
  .strict();

export const ReadSourceInput = z
  .object({
    root: CanonicalString.describe("Absolute Git repository root."),
    path: CanonicalString.max(512).describe("Repository-relative source path."),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(2000).optional(),
  })
  .strict();

export const ChangedPathsInput = z
  .object({
    runId: z.string().uuid(),
  })
  .strict();

export type SourcePathsRequest = z.infer<typeof SourcePathsInput>;
export type ReadSourceRequest = z.infer<typeof ReadSourceInput>;
export type ChangedPathsRequest = z.infer<typeof ChangedPathsInput>;

export interface SourcePathsResponse {
  paths: string[];
  truncated: boolean;
}

export interface ReadSourceResponse {
  path: string;
  content: string;
  startLine: number;
  truncated: boolean;
}

export interface ChangedPathsResponse {
  paths: string[];
  baseGitHead?: string;
  fullReview: boolean;
}

/** Lists model-visible source paths under one active repository boundary. */
export async function listSourcePaths(
  root: string,
  input: SourcePathsRequest,
): Promise<SourcePathsResponse> {
  const ignore = await OpenWikiIgnore.load(root);
  const hints = input.paths?.map(normalizeRepoPath);
  const { tracked, untracked } = await vcs.listPaths(root);
  const candidates = new Set([...tracked, ...untracked].map(normalizeRepoPath));

  const paths = [...candidates]
    .filter((candidate) => !isOpenWikiPath(candidate))
    .filter((candidate) => !ignore.ignores(candidate))
    .filter(
      (candidate) =>
        hints === undefined ||
        hints.some(
          (hint) => candidate === hint || candidate.startsWith(`${hint}/`),
        ),
    )
    .sort(compareStrings);

  const limit = input.limit ?? SOURCE_PATH_LIMIT;
  return { paths: paths.slice(0, limit), truncated: paths.length > limit };
}

/** Reads one bounded source file, honoring `.openwikiignore` and root confinement. */
export async function readSourceFile(
  root: string,
  input: ReadSourceRequest,
): Promise<ReadSourceResponse> {
  const relative = normalizeRepoPath(input.path);
  if (isOpenWikiPath(relative)) {
    throw new HostIntegrationError(
      "invalid_input",
      "Generated OpenWiki pages must be read through openwiki_read.",
    );
  }
  const ignore = await OpenWikiIgnore.load(root);
  if (ignore.ignores(relative)) {
    throw new HostIntegrationError(
      "invalid_input",
      `Path is excluded by .openwikiignore: ${input.path}`,
    );
  }

  const realRoot = await realpath(root);
  const host = path.resolve(realRoot, relative);
  if (!isInside(realRoot, host)) {
    throw new HostIntegrationError(
      "invalid_input",
      "The source path must stay inside the repository.",
    );
  }
  await assertNoEscapingSymlink(realRoot, host);

  const realHost = await realpath(host);
  if (!isInside(realRoot, realHost)) {
    throw new HostIntegrationError(
      "invalid_input",
      "The source path leaves the repository through a symbolic link.",
    );
  }
  const canonicalRelative = path
    .relative(realRoot, realHost)
    .split(path.sep)
    .join("/");
  if (isOpenWikiPath(canonicalRelative) || ignore.ignores(canonicalRelative)) {
    throw new HostIntegrationError(
      "invalid_input",
      `Path is excluded by .openwikiignore: ${input.path}`,
    );
  }

  const stats = await lstat(host);
  if (!stats.isFile()) {
    throw new HostIntegrationError(
      "invalid_input",
      "The source path must name a regular file.",
    );
  }

  const handle = await open(host, "r");
  try {
    const buffer = Buffer.alloc(Math.min(MAX_SOURCE_FILE_BYTES, stats.size));
    const { bytesRead } = await handle.read(
      buffer,
      0,
      buffer.length,
      0,
    );
    const complete = bytesRead < MAX_SOURCE_FILE_BYTES;
    const raw = buffer.subarray(0, bytesRead).toString("utf8");
    const startLine = input.offset ?? 1;
    const lines = raw.split(/\r?\n/u);
    const selected = lines
      .slice(startLine - 1, startLine - 1 + (input.limit ?? lines.length))
      .join("\n");
    const truncated = !complete || selected.length > MAX_SOURCE_BYTES;
    return {
      path: relative,
      content: selected.slice(0, MAX_SOURCE_BYTES),
      startLine,
      truncated,
    };
  } finally {
    await handle.close();
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/** Returns the complete filtered change window for an active durable run. */
export async function changedPathsForRun(
  root: string,
  input: ChangedPathsRequest,
): Promise<ChangedPathsResponse> {
  const state = await readRepositoryRunState(root);
  if (!state || state.runId !== input.runId) {
    throw new HostIntegrationError(
      "invalid_state",
      "No matching OpenWiki run is active in this repository.",
    );
  }

  const ignore = await OpenWikiIgnore.load(root);
  const baseGitHead = state.baseGitHead;
  const readable = baseGitHead
    ? await isReadableGitCommit(root, baseGitHead)
    : false;
  const paths = (await vcs.changedPaths(root, readable ? baseGitHead : undefined))
    .map(normalizeRepoPath)
    .filter((candidate) => !isOpenWikiPath(candidate))
    .filter((candidate) => !ignore.ignores(candidate))
    .sort(compareStrings);

  return {
    paths,
    ...(readable && baseGitHead ? { baseGitHead } : {}),
    fullReview: !readable || ignore.isActive,
  };
}

/** Confirms that the durable run checkpoint still names this session's run. */
export async function assertRunCheckpoint(
  root: string,
  runId: string,
): Promise<void> {
  const state = await readRepositoryRunState(root);
  if (!state || state.runId !== runId) {
    throw new HostIntegrationError(
      "invalid_state",
      "The OpenWiki run checkpoint changed; call openwiki_begin again.",
    );
  }
  await realpath(repositoryRunStatePath(root));
}

function normalizeRepoPath(value: string): string {
  const slashed = value.trim().replace(/\\/gu, "/");
  if (
    slashed.split("/").includes("..") ||
    /^[A-Za-z]:/u.test(slashed) ||
    slashed.startsWith("//")
  ) {
    throw new HostIntegrationError(
      "invalid_input",
      "Paths must stay inside the repository.",
    );
  }
  const normalized = path.posix
    .normalize(`/${slashed.replace(/^\/+/u, "")}`)
    .slice(1);
  if (normalized.length === 0) {
    throw new HostIntegrationError(
      "invalid_input",
      "Paths must stay inside the repository.",
    );
  }
  return normalized;
}

function isOpenWikiPath(value: string): boolean {
  return value === "openwiki" || value.startsWith("openwiki/");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function assertNoEscapingSymlink(root: string, host: string): Promise<void> {
  const relative = path.relative(root, host);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) {
      const real = await realpath(current);
      if (
        real !== root &&
        path.relative(root, real).startsWith("..")
      ) {
        throw new HostIntegrationError(
          "invalid_input",
          "The source path leaves the repository through a symbolic link.",
        );
      }
    }
  }
}
