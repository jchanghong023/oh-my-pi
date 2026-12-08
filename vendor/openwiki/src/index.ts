import { canonicalizeRepositoryRoot } from "./integrations/core/repository-root.js";
import path from "node:path";
import { HostIntegrationError } from "./integrations/core/errors.js";
import type { ProtocolTool } from "./integrations/core/protocol.js";
import {
  acquirePageGrant,
  beginPageWrite,
  endPageWrite,
  releasePageGrant,
  releasePageGrantsForOwner,
} from "./integrations/core/page-ownership.js";
import {
  ChangedPathsInput,
  ReadSourceInput,
  SourcePathsInput,
  type ChangedPathsRequest,
  type ReadSourceRequest,
  type SourcePathsRequest,
  changedPathsForRun,
  listSourcePaths,
  readSourceFile,
} from "./integrations/core/research-tools.js";
import { HostSessionManager } from "./integrations/core/session-manager.js";
import {
  resolveReadableWiki,
  resolveWikiSearchScope,
} from "./linking/wiki-workspaces.js";
import { readRepositoryRunState } from "./generation/run-state.js";
import { withRepositoryMaintenance } from "./generation/repository-run.js";

export { releasePageGrantsForOwner };

/** Every operation accepted by the internal bridge, using upstream raw names. */
export const OPENWIKI_OPERATIONS = [
  "openwiki_list_workspaces",
  "openwiki_list_wikis",
  "openwiki_search",
  "openwiki_read",
  "openwiki_begin",
  "openwiki_submit_plan",
  "openwiki_next_page",
  "openwiki_inspect_page_claims",
  "openwiki_submit_page",
  "openwiki_finish",
  "openwiki_source_paths",
  "openwiki_read_source",
  "openwiki_changed_paths",
] as const;

export type OpenWikiOperation = (typeof OPENWIKI_OPERATIONS)[number];

/** Exact host-approved folders for one operation, resolved before execution. */
export interface OpenWikiApprovalScope {
  roots: readonly string[];
  kind: "read" | "write";
  recursive?: boolean;
  wiki?: string;
}

/** Host context supplied by the explicitly activated Eval bridge. */
export interface OpenWikiSessionContext {
  cwd: string;
  signal?: AbortSignal;
  approve?: (scope: OpenWikiApprovalScope) => Promise<void>;
  [key: string]: unknown;
}

/** Structured, tool-free access to the embedded OpenWiki core. */
export interface OpenWikiSession {
  execute(
    operation: string,
    input: unknown,
    context: OpenWikiSessionContext,
  ): Promise<unknown>;
}

interface ResearchHandler {
  parse(input: unknown): unknown;
  run(input: unknown, root: string): Promise<unknown>;
}

const KNOWN_OPERATIONS = new Set<string>(OPENWIKI_OPERATIONS);
const RUN_OPERATIONS = new Set<string>([
  "openwiki_submit_plan",
  "openwiki_next_page",
  "openwiki_inspect_page_claims",
  "openwiki_submit_page",
  "openwiki_finish",
  "openwiki_changed_paths",
]);
const WRITE_OPERATIONS = new Set<string>([
  "openwiki_begin",
  "openwiki_submit_plan",
  "openwiki_submit_page",
  "openwiki_finish",
]);

/**
 * Canonical Git root for a host-authorized target.
 *
 * Callers may start in a package subdirectory or explicitly select a sibling
 * checkout; the result is the real worktree root the session must authorize.
 * No external Git program is involved.
 */
export async function resolveOpenWikiRepositoryRoot(
  candidate: string,
): Promise<string> {
  return canonicalizeRepositoryRoot(candidate);
}

/**
 * Runs one generic page write under the same lease used by lifecycle submit.
 *
 * The durable checkpoint is re-read while the lease is held; a stale session
 * cannot overwrite a page whose job has already completed in another session.
 */
export async function withOpenWikiPageWrite(
  root: string,
  runId: string,
  jobId: string,
  page: string,
  authorId: string,
  write: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const canonical = await resolveOpenWikiRepositoryRoot(root);
  const virtual = normalizeAssignedPage(canonical, page);
  await withRepositoryMaintenance(canonical, signal, async () => {
    const state = await readRepositoryRunState(canonical);
    const job = state?.runId === runId
      ? state.plan?.pages.find((candidate) => candidate.id === jobId)
      : undefined;
    if (
      !job ||
      normalizeAssignedPage(canonical, job.path) !== virtual ||
      job.status !== "pending"
    ) {
      throw new HostIntegrationError(
        "invalid_state",
        "The OpenWiki page job is no longer pending. Call openwiki_next_page again.",
      );
    }
    await acquirePageGrant(canonical, runId, jobId, authorId);
    let settled = false;
    const onAbort = () => {
      if (settled) releasePageGrant(canonical, runId, jobId, authorId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    beginPageWrite(authorId);
    try {
      await write();
    } catch (error) {
      settled = true;
      releasePageGrant(canonical, runId, jobId, authorId);
      throw error;
    } finally {
      endPageWrite(authorId);
      settled = true;
      if (signal?.aborted) releasePageGrant(canonical, runId, jobId, authorId);
      signal?.removeEventListener("abort", onAbort);
    }
  });
}

/** Canonicalizes both virtual `/openwiki/...` and absolute assigned paths. */
function normalizeAssignedPage(root: string, page: string): string {
  const slashed = page.trim().replace(/\\/gu, "/");
  if (/^\/?openwiki\//u.test(slashed)) {
    return path.posix.normalize(`/${slashed.replace(/^\/+/u, "")}`);
  }
  const relative = path
    .relative(root, path.resolve(slashed))
    .replace(/\\/gu, "/");
  return path.posix.normalize(`/${relative.replace(/^\/+/u, "")}`);
}

/**
 * Creates one tool-free OpenWiki core session.
 *
 * The host owns activation and model access; this object validates a raw
 * operation, confines its repository root, asks the host to approve the exact
 * resolved targets, and delegates to the vendored upstream handlers.
 */
export function createOpenWikiSession(): OpenWikiSession {
  return new EmbeddedOpenWikiSession();
}

class EmbeddedOpenWikiSession implements OpenWikiSession {
  readonly #manager = HostSessionManager.create({ host: "omp" });
  readonly #tools = new Map<string, ProtocolTool>();
  readonly #research = new Map<string, ResearchHandler>();
  readonly #runRoots = new Map<string, string>();

  constructor() {
    for (const tool of this.#manager.tools()) {
      this.#tools.set(tool.name, tool);
    }
    this.#research.set("openwiki_source_paths", {
      parse: (input) => SourcePathsInput.parse(input),
      run: (input, root) => listSourcePaths(root, input as SourcePathsRequest),
    });
    this.#research.set("openwiki_read_source", {
      parse: (input) => ReadSourceInput.parse(input),
      run: (input, root) => readSourceFile(root, input as ReadSourceRequest),
    });
    this.#research.set("openwiki_changed_paths", {
      parse: (input) => ChangedPathsInput.parse(input),
      run: (input, root) => changedPathsForRun(root, input as ChangedPathsRequest),
    });
  }

  async execute(
    operation: string,
    input: unknown,
    context: OpenWikiSessionContext,
  ): Promise<unknown> {
    if (context.signal?.aborted) {
      throw new HostIntegrationError(
        "conflict",
        "The OpenWiki operation was cancelled.",
      );
    }

    const name = canonicalOperation(operation);

    const sessionRoot = await resolveOpenWikiRepositoryRoot(context.cwd);
    const research = this.#research.get(name);
    const tool = this.#tools.get(name);
    if (!research && !tool) {
      throw new HostIntegrationError(
        "invalid_input",
        `Unsupported OpenWiki operation: ${operation}`,
      );
    }

    const parsed = research ? research.parse(input) : (tool as ProtocolTool).schema.parse(input);
    const parsedRoot = readString(parsed, "root");
    const targetRoot =
      parsedRoot === undefined
        ? sessionRoot
        : await resolveOpenWikiRepositoryRoot(parsedRoot);
    if (targetRoot !== sessionRoot) {
      throw new HostIntegrationError(
        "invalid_input",
        "The OpenWiki operation must target the repository authorized by this invocation.",
      );
    }

    if (RUN_OPERATIONS.has(name)) {
      const runId = readString(parsed, "runId");
      const runRoot = runId === undefined ? undefined : this.#runRoots.get(runId);
      if (runRoot === undefined || runRoot !== sessionRoot) {
        throw new HostIntegrationError(
          "invalid_state",
          "No matching OpenWiki run is active in this session. Call openwiki_begin first.",
        );
      }
    }

    const scope = await approvalScope(name, sessionRoot, parsed);
    const externalRoot = scope.roots.some((root) => root !== sessionRoot);
    if (externalRoot && !context.approve) {
      throw new HostIntegrationError(
        "invalid_input",
        "Host approval is required before reading a linked Wiki member outside this invocation's repository.",
      );
    }
    if (context.approve) await context.approve(scope);
    context.signal?.throwIfAborted();

    let result: unknown;
    if (research) {
      const researchRoot = isChangedPaths(name)
        ? (this.#runRoots.get(readString(parsed, "runId") ?? "") as string)
        : targetRoot;
      result = await research.run(parsed, researchRoot);
    } else {
      result = await (tool as ProtocolTool).handle(parsed, {
        signal: context.signal,
        expectedRoots: scope.roots,
        expectedWiki: scope.wiki,
      });
    }

    if (name === "openwiki_begin") {
      this.#runRoots.clear();
      const runId = readString(result, "runId");
      if (runId !== undefined) this.#runRoots.set(runId, sessionRoot);
    } else if (name === "openwiki_finish") {
      const runId = readString(parsed, "runId");
      if (runId !== undefined) this.#runRoots.delete(runId);
    }

    return result;
  }
}

function canonicalOperation(operation: string): string {
  const name = operation.startsWith("openwiki_")
    ? operation
    : `openwiki_${operation}`;
  if (!KNOWN_OPERATIONS.has(name)) {
    throw new HostIntegrationError(
      "invalid_input",
      `Unsupported OpenWiki operation: ${operation}`,
    );
  }
  return name;
}

function isChangedPaths(name: string): boolean {
  return name === "openwiki_changed_paths";
}

/**
 * Resolves the real folders an operation may touch using the same upstream
 * workspace selection used by execution, so approval and scan cannot diverge.
 */
async function approvalScope(
  name: string,
  root: string,
  input: unknown,
): Promise<OpenWikiApprovalScope> {
  if (name === "openwiki_search") {
    const scope = await resolveWikiSearchScope(
      root,
      readString(input, "workspace")?.trim(),
    );
    if (scope.status === "ready") {
      const roots = await Promise.all(
        scope.wikis.map((wiki) => resolveOpenWikiRepositoryRoot(wiki.root)),
      );
      return { roots, kind: "read", recursive: true };
    }
    return { roots: [root], kind: "read", recursive: true };
  }
  if (name === "openwiki_read") {
    const selected = await resolveReadableWiki(
      root,
      readString(input, "wiki")?.trim(),
    );
    return {
      roots: [await resolveOpenWikiRepositoryRoot(selected.root)],
      kind: "read",
      recursive: true,
      wiki: selected.id,
    };
  }
  return {
    roots: [root],
    kind: WRITE_OPERATIONS.has(name) ? "write" : "read",
    recursive: true,
  };
}


function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : undefined;
}
