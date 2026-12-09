import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { OpenWikiLocalShellBackend } from "../agent/docs-only-backend.js";
import { OpenWikiIgnore } from "../agent/openwiki-ignore.js";
import type { RunContext } from "../agent/types.js";
import type {
  RepositoryCommitContext,
  UpdateNoopStatus,
} from "../agent/utils.js";
import {
  createOpenWikiContentSnapshot,
  createRepositorySourceSnapshot,
  createRunContext,
  getRepositoryChangedPaths,
  getRepositoryCommitContext,
  isReadableGitCommit,
  getUpdateNoopStatus,
  persistRunMetadataIfChanged,
  writeLastUpdateMetadata,
} from "../agent/utils.js";
import {
  deserializePreparedWikiState,
  finalizeWikiArtifacts,
  prepareWikiForAuthoring,
  serializePreparedWikiState,
} from "../agent/wiki-finalizer.js";
import { beginRepositoryWikiReplacement } from "../agent/wiki-replacement.js";
import {
  prepareClaimsRuntime,
  type ClaimsRuntime,
} from "../claims/brains/code/runtime.js";
import { normalizeWikiPagePath } from "../claims/brains/code/paths.js";
import { ClaimsStore } from "../claims/brains/code/store.js";
import type {
  GroundingIssue,
  InspectedClaim,
} from "../claims/brains/code/types.js";
import {
  ClaimSessionError,
  EvidenceResourceError,
  EvidenceResolutionError,
} from "../claims/core/errors.js";
import {
  parseFrontmatterFields,
  repairPersistedFile,
} from "../okf/frontmatter.js";
import {
  resolveConceptTypeLabel,
  resolveIndexLabels,
} from "../okf/index-labels.js";
import {
  getPrimaryLanguageSubtag,
  requireResolvedLanguage,
  resolveLanguage,
} from "../platform/language.js";
import { isFileNotFoundError } from "../platform/fs-errors.js";
import { RepositoryRunError } from "./errors.js";
import {
  getCurrentRepositoryPageCompletion,
  readRepositoryPageManifest,
  recordRepositoryPageCompletion,
  replaceRepositoryPageManifest,
  seedRepositoryPageManifest,
  type RepositorySourceCheckpoint,
} from "./page-manifest.js";
import {
  createRepositoryPlan,
  reconcilePageClaims,
  type ProposedPageClaimReconciliation,
  type ProposedRepositoryPlan,
} from "./page-jobs.js";
import {
  readRepositoryRunState,
  removeRepositoryRunState,
  writeRepositoryRunState,
  type PageJob,
  type RepositoryRunActor,
  type RepositoryRunMode,
  type RepositoryRunState,
} from "./run-state.js";

/**
 * Inputs required to start or resume one repository-generation run.
 */
export interface BeginRepositoryRunInput {
  /**
   * Absolute Git repository root for the run.
   */
  root: string;

  /**
   * Repository generation command to start or resume.
   */
  mode: RepositoryRunMode;

  /**
   * Requested documentation language, resolved before persistence.
   */
  language?: string;

  /**
   * Whether update no-op detection must be bypassed.
   */
  force?: boolean;

  /**
   * Actual user and connector context supplied to planning.
   */
  planningContext?: string;

  /**
   * Producer and metadata identities for the current session.
   */
  actor: RepositoryRunActor;

  /**
   * Optional deterministic clock used by production metadata and tests.
   */
  now?: () => Date;

  /** Cancellation forwarded from the activated host operation. */
  signal?: AbortSignal;
}

/**
 * Process-local runtime rebuilt from one durable repository checkpoint.
 */
export interface ActiveRepositoryRun {
  /**
   * Absolute Git repository root owned by the run.
   */
  root: string;

  /**
   * Current authoritative state, replaced only after persistence succeeds.
   */
  state: RepositoryRunState;

  /**
   * Repository backend used by code-owned lifecycle operations.
   */
  backend: OpenWikiLocalShellBackend;

  /**
   * Ignore boundary loaded for source and evidence access.
   */
  ignore: OpenWikiIgnore;

  /**
   * Strict process-local Claims runtime rebuilt from durable state.
   */
  claimsRuntime: ClaimsRuntime;


}

/**
 * Pages sharing one committed source baseline and changed-path window.
 */
export interface RepositoryPageUpdateWindow {
  /**
   * Last committed Git HEAD through which these pages are known correct.
   *
   * @default undefined when no trustworthy baseline exists.
   */
  baseGitHead?: string;

  /**
   * Canonical pages that share this baseline.
   */
  pages: string[];

  /**
   * Visible repository paths changed after the shared baseline.
   */
  changedPaths: string[];

  /**
   * Newest commit messages after the baseline, as hints for the planner.
   *
   * Empty for full-review windows, while `.openwikiignore` is active, and when
   * the history lookup fails.
   */
  commits: RepositoryCommitContext[];

  /**
   * Whether the planner must review without a bounded historical baseline.
   */
  fullReview: boolean;
}

/**
 * Host/model-facing view of an active planning or generation run.
 */
export interface ActiveBeginView {
  /**
   * Discriminator for a run that requires planning or generation.
   */
  status: "active";

  /**
   * Stable UUID required by subsequent lifecycle operations.
   */
  runId: string;

  /**
   * Absolute Git repository root owned by the run.
   */
  root: string;

  /**
   * Repository generation command being executed.
   */
  mode: RepositoryRunMode;

  /**
   * Resolved documentation language.
   */
  language: string;

  /**
   * Whether the language differs from the previous successful run.
   */
  languageChanged: boolean;

  /**
   * Current durable lifecycle phase.
   */
  phase: "planning" | "generating";

  /**
   * Whether this view reconstructs an interrupted durable run.
   */
  resumed: boolean;

  /**
   * Successful update metadata that preceded this run, when present.
   */
  lastUpdate: RunContext["lastUpdate"];

  /**
   * Repository-level OpenWiki instructions supplied to planning.
   */
  wikiGoal?: string;

  /**
   * Repository paths changed since the previous successful Git HEAD.
   */
  changedPaths: string[];

  /**
   * Existing factual pages grouped by their committed update baseline.
   */
  pageUpdateWindows: RepositoryPageUpdateWindow[];

  /**
   * Stable Claims preflight issues supplied to planning.
   */
  claimIssues: readonly GroundingIssue[];

  /**
   * Number of durable page jobs already completed.
   */
  completedPages: number;

  /**
   * Total ordered page jobs, absent until a plan is submitted.
   */
  totalPages?: number;
}

/**
 * Clean update result produced only after strict Claims preflight.
 */
export interface NoopBeginView {
  /**
   * Discriminator for a clean update that requires no generation.
   */
  status: "noop";

  /**
   * Absolute Git repository root checked by preflight.
   */
  root: string;

  /**
   * Fixed mode for no-op lifecycle results.
   */
  mode: "update";

  /**
   * Resolved documentation language used by no-op detection.
   */
  language: string;

  /**
   * Complete successful no-op preflight result.
   */
  updatePreflight: Extract<UpdateNoopStatus, { shouldSkip: true }>;
}

/**
 * Result of beginning/resuming a run or proving a clean update no-op.
 */
export type BeginRepositoryRunResult =
  { view: ActiveBeginView; run: ActiveRepositoryRun } | { view: NoopBeginView };

const MAINTENANCE_LOCK_DOMAIN = "omp-openwiki-maintenance-v1";

/**
 * Serializes repository maintenance across processes with an OS-backed lease.
 *
 * The lock file lives in the OS temp directory, keyed by a digest of the
 * canonical checkout, so normal runs never write outside `openwiki/` and
 * sessions in different processes cannot advance the same durable checkpoint.
 */
export async function withRepositoryMaintenance<T>(
  root: string,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const canonical = await realpath(root);
  const digest = createHash("sha256")
    .update(MAINTENANCE_LOCK_DOMAIN)
    .update("\0")
    .update(canonical)
    .digest("hex");
  const lockTarget = path.join(os.tmpdir(), `omp-openwiki-${digest}.lock`);
  return withFileLock(
    lockTarget,
    async () => {
      assertNotAborted(signal);
      return operation();
    },
    { signal, retries: 200, retryDelayMs: 50 },
  );
}

/**
 * Runs one durable mutation after every earlier mutation on this checkout.
 *
 * The latest checkpoint is re-read while the lease is held; a stale in-memory
 * run from another session can never overwrite newer durable progress.
 */
async function withRunMutation<T>(
  run: ActiveRepositoryRun,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const expected = stableStringify(run.state);
  return withRepositoryMaintenance(run.root, signal, async () => {
    const latest = await readRepositoryRunState(run.root);
    if (
      !latest ||
      latest.runId !== run.state.runId ||
      stableStringify(latest) !== expected
    ) {
      throw new RepositoryRunError(
        "conflict",
        "The OpenWiki checkpoint changed in another session. Call openwiki_begin again.",
      );
    }
    run.state = latest;
    assertNotAborted(signal);
    return operation();
  });
}

/** Canonical revision string independent of object field insertion order. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

/** Stops at a safe boundary without removing an already durable checkpoint. */
function assertNotAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

/**
 * Finds one page job that a worker may still act on.
 *
 * Any pending job qualifies, not only the first one in queue order, so several
 * workers can own distinct jobs at the same time. Ownership is process-local;
 * the durable checkpoint only records `pending`, `skipped`, and `complete`.
 *
 * @param run - Active run with a durably installed plan.
 * @param jobId - Page job identifier supplied by the worker.
 * @param action - Past-tense verb named in the rejection message.
 * @returns The pending page job.
 */
function requirePendingJob(
  run: ActiveRepositoryRun,
  jobId: string,
  action: string,
): PageJob {
  const job = run.state.plan?.pages.find(({ id }) => id === jobId);
  if (!job || job.status !== "pending") {
    throw new RepositoryRunError(
      "invalid_state",
      `Only a pending OpenWiki page job may be ${action}.`,
    );
  }
  return job;
}

/**
 * Projects the active run's immutable source identity into page coverage.
 *
 * @param state - Durable active repository run state.
 * @returns Source checkpoint shared by every page in the current plan.
 */
export function getRepositoryRunSourceCheckpoint(
  state: RepositoryRunState,
): RepositorySourceCheckpoint {
  return {
    sourceFingerprint: state.sourceFingerprint,
    ...(state.targetGitHead ? { gitHead: state.targetGitHead } : {}),
  };
}

/**
 * Starts a fresh durable run or reconstructs an interrupted run.
 *
 * Fresh init releases its rollback backup only after run state and interrupted
 * metadata are durable. Resume invalidates the whole plan on source drift.
 *
 * @param input - Repository, mode, context, actor, and optional test clock.
 * @returns Active resumable state or a strictly proven update no-op.
 */
export async function beginRepositoryRun(
  input: BeginRepositoryRunInput,
): Promise<BeginRepositoryRunResult> {
  return withRepositoryMaintenance(input.root, input.signal, () =>
    beginRepositoryRunUnlocked(input),
  );
}

async function beginRepositoryRunUnlocked(
  input: BeginRepositoryRunInput,
): Promise<BeginRepositoryRunResult> {
  const now = input.now ?? (() => new Date());
  assertNotAborted(input.signal);
  // Reject an unrecognized language before touching the repository. Falling
  // back to English here would persist the wrong language in run state, and
  // resume refuses to change a started run's language, so the caller could not
  // correct the typo without deleting OpenWiki's own state files.
  const resolvedRequest = resolveLanguage(input.language);
  if (resolvedRequest.kind === "unrecognized") {
    throw new RepositoryRunError("invalid_input", resolvedRequest.message);
  }
  const requestedLanguage =
    resolvedRequest.kind === "resolved" ? resolvedRequest.language : undefined;


  const persisted = await readRepositoryRunState(input.root);
  if (persisted) {
    return resumeRepositoryRun(input, persisted);
  }

  const context = await createRunContext(
    input.root,
    "repository",
    input.language,
  );
  const language = context.language ?? "en";
  const languageChanged =
    requestedLanguage !== undefined &&
    getPrimaryLanguageSubtag(requestedLanguage) !==
      getPrimaryLanguageSubtag(context.lastUpdate?.language);
  const ignore = await OpenWikiIgnore.load(input.root);

  const replacement =
    input.mode === "init"
      ? await beginRepositoryWikiReplacement(input.root)
      : undefined;
  let runStateWritten = false;
  let replacementCommitted = false;

  try {
    const backend = createRepositoryBackend(input.root, ignore);
    const claimsRuntime = await prepareClaimsRuntime(
      input.mode,
      "repository",
      input.root,
      ignore,
      () => undefined,
      { resumeInit: false },
    );
    if (!claimsRuntime) {
      throw new Error("Repository Claims runtime was not prepared.");
    }

    const claimsStore = new ClaimsStore(input.root);
    const initialPages = await claimsStore.discoverPages();
    const source = await createRepositorySourceSnapshot(input.root, ignore);
    if (
      input.mode === "update" &&
      context.lastUpdate?.gitHead &&
      context.lastUpdate.status === "complete"
    ) {
      assertNotAborted(input.signal);
      await seedRepositoryPageManifest(
        input.root,
        initialPages,
        context.lastUpdate.gitHead,
      );
    }
    if (input.mode === "update") {
      assertNotAborted(input.signal);
      await fastForwardUnchangedRepositoryPageCoverage(
        input.root,
        ignore,
        initialPages,
        {
          sourceFingerprint: source.fingerprint,
          ...(source.gitHead ? { gitHead: source.gitHead } : {}),
        },
      );
    }
    const seededManifest =
      input.mode === "update"
        ? await readRepositoryPageManifest(input.root)
        : undefined;
    const hasCompleteBaselineCoverage =
      input.mode !== "update" ||
      initialPages.every((page) => seededManifest?.pages[page] !== undefined);

    // Claims validation precedes update no-op detection. A clean Git status
    // cannot hide stale or unresolved grounding state.
    if (input.mode === "update" && input.force !== true) {
      const preflight = await getUpdateNoopStatus(
        input.root,
        ignore,
        input.language,
      );
      if (
        preflight.shouldSkip &&
        claimsRuntime.issueCount === 0 &&
        hasCompleteBaselineCoverage
      ) {
        assertNotAborted(input.signal);
        const source = await createRepositorySourceSnapshot(input.root, ignore);
        assertNotAborted(input.signal);
        await claimsRuntime.finalize(now().toISOString());
        const stableSource = await createRepositorySourceSnapshot(
          input.root,
          ignore,
        );
        if (stableSource.fingerprint === source.fingerprint) {
          assertNotAborted(input.signal);
          await replaceRepositoryPageManifest(input.root, initialPages, {
            sourceFingerprint: source.fingerprint,
            ...(source.gitHead ? { gitHead: source.gitHead } : {}),
          });
          const publishedSource = await createRepositorySourceSnapshot(
            input.root,
            ignore,
          );
          if (publishedSource.fingerprint === source.fingerprint) {
            assertNotAborted(input.signal);
            await writeLastUpdateMetadata(
              "update",
              input.root,
              preflight.model,
              "repository",
              "complete",
              preflight.language,
            );
            return {
              view: {
                status: "noop",
                root: input.root,
                mode: "update",
                language,
                updatePreflight: preflight,
              },
            };
          }
        }
      }
    }

    const beforeContentSnapshot = await createOpenWikiContentSnapshot(
      input.root,
      "repository",
    );
    assertNotAborted(input.signal);
    const preparedWiki = await prepareWikiForAuthoring({
      backend,
      outputMode: "repository",
      conceptType: resolveConceptTypeLabel(language),
    });
    const requiredRewritePages =
      input.mode === "update" && languageChanged ? initialPages : [];

    const state: RepositoryRunState = {
      schemaVersion: 1,
      runId: randomUUID(),
      mode: input.mode,
      phase: "planning",
      startedAt: now().toISOString(),
      language,
      languageChanged,
      requiredRewritePages,
      initialPages,
      sourceFingerprint: source.fingerprint,
      ...(source.gitHead ? { targetGitHead: source.gitHead } : {}),
      ...(input.planningContext
        ? { planningContext: input.planningContext }
        : {}),
      actor: { ...input.actor },
      previousLastUpdate: context.lastUpdate,
      ...(context.lastUpdate?.gitHead
        ? { baseGitHead: context.lastUpdate.gitHead }
        : {}),
      ...(context.wikiGoal ? { wikiGoal: context.wikiGoal } : {}),
      beforeContentSnapshot,
      preparedWiki: serializePreparedWikiState(preparedWiki),
    };

    // This is the durability point. For init, the existing replacement backup
    // remains recoverable until both state and interrupted metadata are durable.
    assertNotAborted(input.signal);
    await writeRepositoryRunState(input.root, state);
    runStateWritten = true;
    await writeLastUpdateMetadata(
      input.mode,
      input.root,
      input.actor.metadataModel,
      "repository",
      "interrupted",
      language,
      context.lastUpdate?.gitHead ?? null,
    );

    // Critical: do NOT hold the old init backup until finish. Once the run state
    // is durable, partial pages are the recovery mechanism.
    if (replacement) {
      await replacement.commit();
      replacementCommitted = true;
    }

    const run: ActiveRepositoryRun = {
      root: input.root,
      state,
      backend,
      ignore,
      claimsRuntime,
    };
    return {
      run,
      view: await toActiveBeginView(run, false),
    };
  } catch (error) {
    if (replacement && !replacementCommitted) {
      // A rolled-back init must never leave resumable state for the discarded
      // replacement wiki. Remove the new state before restoring the old wiki.
      if (runStateWritten) {
        await removeRepositoryRunState(input.root);
      }
      await replacement.rollback();
    }
    // For update, never delete a successfully-written .run.json here. If a late
    // preparation/metadata step failed, that state is exactly what makes the
    // next begin resumable. Atomic state writes mean there is no partial file to
    // clean up.
    throw error;
  }
}

/**
 * True when a backend result error indicates a file does not exist.
 *
 * Matches both the standard `"file_not_found"` error code used by some backends
 * and the human-readable `"Error: File '...' not found"` string returned by
 * DeepAgents' filesystem backends (see #765).
 */
function isNotFoundBackendError(error: string): boolean {
  return error === "file_not_found" || error.includes("not found");
}

/**
 * Reconstructs a durable run and invalidates its complete plan on source drift.
 *
 * @param input - Current begin request used to validate the durable owner.
 * @param state - Valid persisted repository run state.
 * @returns Reconstructed active run and host-facing resume view.
 */
async function resumeRepositoryRun(
  input: BeginRepositoryRunInput,
  state: RepositoryRunState,
): Promise<BeginRepositoryRunResult> {
  let activeState = state;
  if (state.mode !== input.mode) {
    throw new RepositoryRunError(
      "conflict",
      `An interrupted OpenWiki ${state.mode} run already exists. Resume that run before starting ${input.mode}.`,
    );
  }

  const requestedLanguage = requireResolvedLanguage(input.language);
  if (requestedLanguage && requestedLanguage !== state.language) {
    throw new RepositoryRunError(
      "conflict",
      `Interrupted OpenWiki run uses ${state.language}; resume it before changing the wiki language to ${requestedLanguage}.`,
    );
  }

  const ignore = await OpenWikiIgnore.load(input.root);
  const currentSource = await createRepositorySourceSnapshot(
    input.root,
    ignore,
  );
  const sourceChanged = currentSource.fingerprint !== state.sourceFingerprint;
  const resetSkippedPages =
    state.plan?.pages.some(({ status }) => status === "skipped") ?? false;
  let nextState: RepositoryRunState = {
    ...state,
    actor: { ...input.actor },
    ...(state.plan && resetSkippedPages
      ? {
          plan: {
            ...state.plan,
            pages: state.plan.pages.map((page) =>
              page.status === "skipped"
                ? { ...page, status: "pending" as const }
                : page,
            ),
          },
        }
      : {}),
  };
  if (sourceChanged) {
    nextState.phase = "planning";
    nextState.sourceFingerprint = currentSource.fingerprint;
    if (currentSource.gitHead) {
      nextState.targetGitHead = currentSource.gitHead;
    } else {
      delete nextState.targetGitHead;
    }
    delete nextState.plan;
  } else {
    if (!nextState.targetGitHead && currentSource.gitHead) {
      nextState.targetGitHead = currentSource.gitHead;
    }
    nextState = await reconcileManifestPageJobs(
      input.root,
      nextState,
      state.actor.producerActor,
    );
  }
  // A finish-time drift check already stores the replacement fingerprint, so
  // the next begin may see sourceChanged=false. Plan absence is the durable
  // signal that new planning context may replace the prior context.
  if (!nextState.plan && input.planningContext) {
    nextState.planningContext = input.planningContext;
  }
  if (stableStringify(nextState) !== stableStringify(state)) {
    assertNotAborted(input.signal);
    await writeRepositoryRunState(input.root, nextState);
    activeState = nextState;
  }

  const backend = createRepositoryBackend(input.root, ignore);
  const claimsRuntime = await prepareClaimsRuntime(
    activeState.mode,
    "repository",
    input.root,
    ignore,
    () => undefined,
    { resumeInit: activeState.mode === "init" },
  );
  if (!claimsRuntime) {
    throw new Error("Repository Claims runtime was not prepared.");
  }

  const run: ActiveRepositoryRun = {
    root: input.root,
    state: activeState,
    backend,
    ignore,
    claimsRuntime,
  };
  return {
    run,
    view: await toActiveBeginView(run, true),
  };
}

/**
 * Reconciles the transient queue with authoritative completed-page coverage.
 *
 * @param root - Absolute repository root.
 * @param state - Durable run state for the unchanged active source.
 * @param legacyCompletedBy - Producer used for legacy completed jobs.
 * @returns State with manifest-proven pending jobs promoted to complete.
 * @throws RepositoryRunError when a completed job cannot re-prove durable state.
 */
async function reconcileManifestPageJobs(
  root: string,
  state: RepositoryRunState,
  legacyCompletedBy: string,
): Promise<RepositoryRunState> {
  if (!state.plan) return state;
  const source = getRepositoryRunSourceCheckpoint(state);
  let changed = false;
  const pages: PageJob[] = [];
  for (const page of state.plan.pages) {
    let current = await getCurrentRepositoryPageCompletion(
      root,
      page.path,
      source,
    );
    if (page.status === "complete" && !current) {
      // Deterministic finish may rewrite a completed page and its sidecar before
      // a later failure leaves `.run.json` in place. Re-prove those exact bytes
      // instead of rejecting a safely resumable finish. Unpaired edits still
      // fail closed inside recordRepositoryPageCompletion.
      current = await recordRepositoryPageCompletion(
        root,
        page.path,
        source,
        page.completedBy ?? legacyCompletedBy,
        state.runId,
      );
    }
    if (
      page.status === "complete" &&
      current &&
      (!current.completedBy || current.completedRunId !== state.runId)
    ) {
      current = await recordRepositoryPageCompletion(
        root,
        page.path,
        source,
        page.completedBy ?? legacyCompletedBy,
        state.runId,
      );
    }
    if (page.status === "pending" && current?.completedRunId === state.runId) {
      pages.push({
        ...page,
        status: "complete" as const,
        completedBy: current.completedBy ?? legacyCompletedBy,
      });
      changed = true;
    } else if (page.status === "complete" && !page.completedBy) {
      pages.push({
        ...page,
        completedBy: current?.completedBy ?? legacyCompletedBy,
      });
      changed = true;
    } else {
      pages.push(page);
    }
  }
  if (!changed) return state;
  return { ...state, plan: { ...state.plan, pages } };
}

/**
 * Creates the docs-only backend used by code-owned repository lifecycle work.
 *
 * @param root - Absolute repository root.
 * @param ignore - Loaded repository read boundary.
 * @returns Confined backend for deterministic wiki mutations.
 */
function createRepositoryBackend(
  root: string,
  ignore: OpenWikiIgnore,
): OpenWikiLocalShellBackend {
  return new OpenWikiLocalShellBackend({
    openWikiIgnore: ignore,
    rootDir: root,
  });
}

/**
 * Projects process-local run state into the host/model-facing begin response.
 *
 * @param run - Active process-local repository run.
 * @param resumed - Whether the run was rebuilt from durable state.
 * @returns Planning/generation view with changed paths and Claims issues.
 */
async function toActiveBeginView(
  run: ActiveRepositoryRun,
  resumed: boolean,
): Promise<ActiveBeginView> {
  const pages = run.state.plan?.pages ?? [];
  const pageUpdateWindows =
    run.state.mode === "update"
      ? await getRepositoryPageUpdateWindows(
          run.root,
          run.ignore,
          run.state.initialPages,
        )
      : [];
  const changedPaths = [
    ...new Set(pageUpdateWindows.flatMap((window) => window.changedPaths)),
  ].sort(compareCodeUnits);
  return {
    status: "active",
    runId: run.state.runId,
    root: run.root,
    mode: run.state.mode,
    language: run.state.language,
    languageChanged: run.state.languageChanged,
    phase: run.state.phase,
    resumed,
    lastUpdate: run.state.previousLastUpdate,
    ...(run.state.wikiGoal ? { wikiGoal: run.state.wikiGoal } : {}),
    changedPaths,
    pageUpdateWindows,
    claimIssues: run.claimsRuntime.issues,
    completedPages: pages.filter(({ status }) => status === "complete").length,
    ...(run.state.plan ? { totalPages: pages.length } : {}),
  };
}

/**
 * Groups existing pages by their committed Git baseline for update planning.
 *
 * @param root - Absolute repository root.
 * @param ignore - Active repository read boundary.
 * @param pages - Factual pages present when the run began.
 * @returns Stable baseline cohorts with their visible changed paths.
 */
async function getRepositoryPageUpdateWindows(
  root: string,
  ignore: OpenWikiIgnore,
  pages: readonly string[],
): Promise<RepositoryPageUpdateWindow[]> {
  const manifest = await readRepositoryPageManifest(root);
  const pagesByBaseline = new Map<string, string[]>();
  for (const page of pages) {
    const baseline = manifest.pages[page]?.gitHead ?? "";
    const group = pagesByBaseline.get(baseline) ?? [];
    group.push(page);
    pagesByBaseline.set(baseline, group);
  }

  const windows: RepositoryPageUpdateWindow[] = [];
  const baselines = [...pagesByBaseline.keys()].sort(compareCodeUnits);
  for (const baseline of baselines) {
    const fullReview =
      baseline.length === 0 || !(await isReadableGitCommit(root, baseline));
    windows.push({
      ...(baseline ? { baseGitHead: baseline } : {}),
      pages: [...(pagesByBaseline.get(baseline) ?? [])].sort(compareCodeUnits),
      changedPaths: await getRepositoryChangedPaths(
        root,
        ignore,
        baseline || undefined,
      ),
      commits: fullReview
        ? []
        : await getRepositoryCommitContext(root, ignore, baseline),
      fullReview,
    });
  }
  return windows;
}

/**
 * Advances page coverage across commits that changed only generated wiki files.
 *
 * @param root - Absolute repository root.
 * @param ignore - Active repository read boundary.
 * @param pages - Factual pages present when the run began.
 * @param source - Current source checkpoint to fast-forward to.
 */
async function fastForwardUnchangedRepositoryPageCoverage(
  root: string,
  ignore: OpenWikiIgnore,
  pages: readonly string[],
  source: RepositorySourceCheckpoint,
): Promise<void> {
  if (!source.gitHead) return;

  const manifest = await readRepositoryPageManifest(root);
  // Pages usually share a baseline, and every Git lookup starts a process.
  const unchangedByBaseline = new Map<string, boolean>();
  for (const page of [...pages].sort(compareCodeUnits)) {
    const entry = manifest.pages[page];
    if (!entry?.gitHead || entry.gitHead === source.gitHead) continue;

    let unchanged = unchangedByBaseline.get(entry.gitHead);
    if (unchanged === undefined) {
      // An unreadable baseline (shallow clone, rewritten history) hides which
      // paths changed, so the page keeps its checkpoint and gets reviewed.
      unchanged =
        (await isReadableGitCommit(root, entry.gitHead)) &&
        (await getRepositoryChangedPaths(root, ignore, entry.gitHead))
          .length === 0;
      unchangedByBaseline.set(entry.gitHead, unchanged);
    }
    if (!unchanged) continue;

    await recordRepositoryPageCompletion(
      root,
      page,
      source,
      entry.completedBy,
      entry.completedRunId,
    );
  }
}

/**
 * Validates and durably installs the ordered PageJob queue.
 *
 * @param run - Active planning or generation run.
 * @param input - Complete proposed repository plan.
 * @returns Accepted queue size.
 */
export async function submitRepositoryPlan(
  run: ActiveRepositoryRun,
  input: ProposedRepositoryPlan,
  signal?: AbortSignal,
): Promise<{ status: "accepted"; totalPages: number }> {
  return withRunMutation(
    run,
    () => submitRepositoryPlanUnlocked(run, input, signal),
    signal,
  );
}

async function submitRepositoryPlanUnlocked(
  run: ActiveRepositoryRun,
  input: ProposedRepositoryPlan,
  signal?: AbortSignal,
): Promise<{ status: "accepted"; totalPages: number }> {
  if (run.state.plan) {
    // Do not silently replace a persisted plan. A duplicated host tool call is
    // safe only when it describes the same semantic plan.
    const proposed = createRepositoryPlan(
      run.state.mode,
      input,
      run.claimsRuntime.issues,
      run.state.requiredRewritePages,
    );
    if (!samePlanIgnoringJobIds(run.state.plan, proposed)) {
      throw new RepositoryRunError(
        "invalid_state",
        "This OpenWiki run already has a different persisted plan.",
      );
    }
    return { status: "accepted", totalPages: run.state.plan.pages.length };
  }

  if (run.state.phase !== "planning") {
    throw new RepositoryRunError(
      "invalid_state",
      "OpenWiki plan can only be submitted during planning.",
    );
  }

  const plan = createRepositoryPlan(
    run.state.mode,
    input,
    run.claimsRuntime.issues,
    run.state.requiredRewritePages,
  );
  const nextState: RepositoryRunState = {
    ...run.state,
    phase: "generating",
    plan,
  };
  assertNotAborted(signal);
  await writeRepositoryRunState(run.root, nextState);
  run.state = nextState;
  return { status: "accepted", totalPages: plan.pages.length };
}

/**
 * Compares semantic plans while ignoring generated job IDs and progress state.
 *
 * @param left - Existing durable semantic plan.
 * @param right - Newly normalized duplicate submission.
 * @returns Whether both plans express identical ordered work.
 */
function samePlanIgnoringJobIds(
  left: NonNullable<RepositoryRunState["plan"]>,
  right: NonNullable<RepositoryRunState["plan"]>,
): boolean {
  const simplify = (plan: NonNullable<RepositoryRunState["plan"]>) => ({
    pages: plan.pages.map(
      ({ path, title, purpose, seedPaths, relatedPages, instructions }) => ({
        path,
        title,
        purpose,
        seedPaths,
        relatedPages,
        instructions,
      }),
    ),
    deletePages: [...plan.deletePages],
    deferredClaimPages: [...(plan.deferredClaimPages ?? [])],
  });
  return JSON.stringify(simplify(left)) === JSON.stringify(simplify(right));
}

/**
 * Next pending job with current page context, or queue completion.
 */
export type NextRepositoryPageResult =
  | {
      status: "pending";
      job: PageJob & {
        mode: RepositoryRunMode;
        existing: boolean;
        existingClaimCount: number;
        claimsRequiringAttention: InspectedClaim[];
      };
    }
  | { status: "complete" };

/**
 * Returns the first pending job without reserving or mutating it.
 *
 * @param run - Active run with a durably installed plan.
 * @returns Next available pending job context, or completion when none remains.
 */
export async function nextRepositoryPage(
  run: ActiveRepositoryRun,
  signal?: AbortSignal,
): Promise<NextRepositoryPageResult> {
  assertNotAborted(signal);
  const plan = run.state.plan;
  if (!plan || run.state.phase !== "generating") {
    throw new RepositoryRunError(
      "invalid_state",
      "Submit the OpenWiki plan before requesting page work.",
    );
  }

  const job = plan.pages.find(({ status }) => status === "pending");
  if (!job) return { status: "complete" };

  let existing = false;
  try {
    const read = await run.backend.readRaw(job.path);
    existing = !read.error && read.data?.content !== undefined;
  } catch (error) {
    if (!isFileNotFoundError(error)) throw error;
  }

  const existingClaims = run.claimsRuntime.session.inspectClaims(job.path);
  return {
    status: "pending",
    job: {
      ...job,
      mode: run.state.mode,
      existing,
      existingClaimCount: existingClaims.length,
      claimsRequiringAttention: existingClaims.filter(({ issue }) => issue),
    },
  };
}

/**
 * Returns the complete compact Claim set for one pending page on demand.
 *
 * Normal focused updates do not need this payload: current issue-free Claims
 * are retained deterministically. Workers use this only when they intentionally
 * revise or remove otherwise-current page content and need the owning Claim ids.
 *
 * @param run - Active run with a durably installed plan.
 * @param jobId - Pending page job identifier owned by the caller.
 * @returns Complete model-facing Claims without opaque evidence versions.
 */
export function inspectRepositoryPageClaims(
  run: ActiveRepositoryRun,
  jobId: string,
  signal?: AbortSignal,
): { page: string; claims: InspectedClaim[] } {
  assertNotAborted(signal);
  const current = requirePendingJob(run, jobId, "inspected");
  return {
    page: current.path,
    claims: run.claimsRuntime.session.inspectClaims(current.path),
  };
}

async function restoreRepositoryPageMarkdown(
  run: ActiveRepositoryRun,
  page: string,
  markdown: string | null,
): Promise<void> {
  const result =
    markdown === null
      ? await run.backend.delete(page)
      : await run.backend.write(page, markdown);
  if (
    result.error &&
    !(markdown === null && isNotFoundBackendError(result.error))
  ) {
    throw new RepositoryRunError(
      "invalid_state",
      `Could not restore ${page}: ${result.error}`,
    );
  }
}

/**
 * Persists one submitted page and proves its Claims before completing its job.
 *
 * Raw Markdown travels in the `openwiki_submit_page` payload: Core writes only
 * the assigned page, validates it, and advances the checkpoint under the
 * existing cross-process checkout mutation lock. A rejected write restores the
 * page's pre-submit Markdown through the upstream snapshot path, so a failed
 * attempt never replaces an existing Wiki page. The job stays pending, making
 * the failure retryable without a second owner or lock.
 */
export async function submitRepositoryPage(
  run: ActiveRepositoryRun,
  input: { jobId: string; markdown?: string } & ProposedPageClaimReconciliation,
  signal?: AbortSignal,
): Promise<{ status: "complete"; page: string; remaining: number }> {
  return withRunMutation(
    run,
    () => submitRepositoryPageUnlocked(run, input, signal),
    signal,
  );
}

async function submitRepositoryPageUnlocked(
  run: ActiveRepositoryRun,
  input: { jobId: string; markdown?: string } & ProposedPageClaimReconciliation,
  signal?: AbortSignal,
): Promise<{ status: "complete"; page: string; remaining: number }> {
  const plan = run.state.plan;
  if (!plan || run.state.phase !== "generating") {
    throw new RepositoryRunError(
      "invalid_state",
      "Submit the OpenWiki plan before submitting pages.",
    );
  }

  const requested = plan.pages.find(({ id }) => id === input.jobId);
  if (!requested) {
    throw new RepositoryRunError("not_found", "Unknown OpenWiki page job.");
  }

  if (requested.status === "complete") {
    return {
      status: "complete",
      page: requested.path,
      remaining: plan.pages.filter(({ status }) => status === "pending").length,
    };
  }

  const current = requirePendingJob(run, requested.id, "submitted");

  const previousMarkdown = await readSubmittedPageMarkdown(run, current.path);
  const markdown = input.markdown;
  const wroteMarkdown = markdown !== undefined;
  if (markdown !== undefined) {
    const write = await run.backend.write(current.path, markdown);
    if (write.error) {
      throw new RepositoryRunError(
        "invalid_state",
        `Could not write ${current.path}: ${write.error}`,
      );
    }
  } else if (previousMarkdown === null) {
    throw new RepositoryRunError(
      "invalid_input",
      `Submit markdown for ${current.path} before submitting its page job.`,
    );
  }

  let frontmatter;
  try {
    frontmatter = await repairPersistedFile(
      run.backend,
      current.path,
      resolveConceptTypeLabel(run.state.language),
    );
  } catch (error) {
    if (wroteMarkdown) {
      await restoreRepositoryPageMarkdown(run, current.path, previousMarkdown);
    }
    throw error;
  }
  if (!frontmatter.validation.valid) {
    if (wroteMarkdown) {
      await restoreRepositoryPageMarkdown(run, current.path, previousMarkdown);
    }
    const details = frontmatter.validation.issues
      .map(
        ({ code, line, message }) =>
          `[${code}]${line ? ` line ${line}:` : ""} ${message}`,
      )
      .join("; ");
    throw new RepositoryRunError(
      "invalid_input",
      `Could not deterministically repair front matter in ${current.path}: ${details}`,
    );
  }

  try {
    await reconcilePageClaims(run.claimsRuntime.session, current.path, input);
    // Persist the page's dirty Claim state before recording job completion.
    // Prove this page is durable before advancing the queue; the strict
    // whole-run proof waits until every PageJob is complete.
    //
    // Pages still owned by other pending jobs are excluded: a concurrent
    // worker may be mid-edit on them, so projecting a verification stamp
    // into their front matter or rehashing their sidecar here would record
    // transient bytes. Their own submit (or finish) finalizes them.
    const otherPendingPages = new Set([
      ...plan.pages
        .filter(({ id, status }) => status === "pending" && id !== current.id)
        .map(({ path }) => path),
      ...(plan.deferredClaimPages ?? []),
    ]);
    await run.claimsRuntime.finalize(run.state.startedAt, otherPendingPages);
    await assertPageClaimsDurable(run, current.path);
  } catch (error) {
    // Classify before restoring: retryable page/evidence validation, including
    // unsafe evidence paths, must not leave rejected replacement bytes in the
    // Wiki, while persistence, checkpoint, abort, and conflict failures keep
    // their original classification and are never masked by an unrelated
    // restore.
    const retryable =
      (error instanceof RepositoryRunError && error.code === "invalid_input") ||
      error instanceof ClaimSessionError ||
      error instanceof EvidenceResourceError ||
      error instanceof EvidenceResolutionError;
    if (wroteMarkdown && retryable) {
      await restoreRepositoryPageMarkdown(run, current.path, previousMarkdown);
    }
    if (error instanceof RepositoryRunError) throw error;
    throw new RepositoryRunError(
      "invalid_input",
      error instanceof Error ? error.message : "Claims validation failed.",
    );
  }

  await recordRepositoryPageCompletion(
    run.root,
    current.path,
    getRepositoryRunSourceCheckpoint(run.state),
    run.state.actor.producerActor,
    run.state.runId,
  );

  const nextPlan = {
    ...plan,
    pages: plan.pages.map((page) =>
      page.id === current.id
        ? {
            ...page,
            status: "complete" as const,
            completedBy: run.state.actor.producerActor,
          }
        : page,
    ),
  };
  const nextState: RepositoryRunState = {
    ...run.state,
    plan: nextPlan,
  };
  assertNotAborted(signal);
  await writeRepositoryRunState(run.root, nextState);
  run.state = nextState;

  return {
    status: "complete" as const,
    page: current.path,
    remaining: nextPlan.pages.filter(({ status }) => status === "pending")
      .length,
  };
}

/** Reads the current page text as the rollback point for a rejected submit. */
async function readSubmittedPageMarkdown(
  run: ActiveRepositoryRun,
  page: string,
): Promise<string | null> {
  try {
    const read = await run.backend.readRaw(page);
    const content = read.data?.content;
    if (read.error || content === undefined || content instanceof Uint8Array) {
      return null;
    }
    return content;
  } catch (error) {
    if (!isFileNotFoundError(error)) throw error;
    return null;
  }
}

/**
 * Proves one page's complete Claims, page version, and verification are durable.
 *
 * @param run - Active run containing authoritative process-local Claims.
 * @param page - Canonical factual page path to prove.
 * @param retryOperation - Lifecycle operation named in retry diagnostics.
 */
async function assertPageClaimsDurable(
  run: ActiveRepositoryRun,
  page: string,
  retryOperation: "submit_page" | "finish" = "submit_page",
): Promise<void> {
  const store = new ClaimsStore(run.root);
  const persisted = await store.loadPage(page);
  if (!persisted) {
    throw new RepositoryRunError(
      "invalid_state",
      `Claims for ${page} were not durably persisted; retry ${retryOperation}.`,
    );
  }

  const currentPageVersion = await store.hashPage(page);
  if (persisted.pageVersion !== currentPageVersion) {
    throw new RepositoryRunError(
      "invalid_state",
      `Claims for ${page} do not match the current Markdown bytes; retry ${retryOperation}.`,
    );
  }

  if (!persisted.verification) {
    throw new RepositoryRunError(
      "invalid_state",
      `Claims for ${page} were not verified; retry ${retryOperation}.`,
    );
  }

  const verified: unknown = parseFrontmatterFields(
    await store.readMarkdown(page),
  )?.verified;
  const verificationEvents: unknown[] = Array.isArray(verified)
    ? verified
    : verified === undefined
      ? []
      : [verified];
  const verificationProjected = verificationEvents.some(
    (event) =>
      isVerificationEvent(event) &&
      event.by === persisted.verification?.by &&
      event.at === persisted.verification?.at,
  );
  if (!verificationProjected) {
    throw new RepositoryRunError(
      "invalid_state",
      `Claims verification for ${page} was not durably projected; retry ${retryOperation}.`,
    );
  }

  const expected = run.claimsRuntime.session.inspectClaims(page);
  const persistedById = new Map(
    persisted.claims.map((claim) => [claim.id, claim]),
  );
  if (persistedById.size !== expected.length) {
    throw new RepositoryRunError(
      "invalid_state",
      `Claims for ${page} were only partially persisted; retry ${retryOperation}.`,
    );
  }

  for (const claim of expected) {
    const durable = persistedById.get(claim.id);
    if (
      !durable ||
      durable.statement !== claim.statement ||
      !sameResourceSet(
        durable.evidence.map(({ resource }) => resource),
        claim.evidence,
      )
    ) {
      throw new RepositoryRunError(
        "invalid_state",
        `Claims for ${page} were only partially persisted; retry ${retryOperation}.`,
      );
    }
  }
}

/**
 * Narrows one frontmatter value to a complete verification event.
 *
 * @param value - Unknown parsed frontmatter value.
 * @returns Whether the value carries string actor and timestamp fields.
 */
function isVerificationEvent(
  value: unknown,
): value is { by: string; at: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "by" in value &&
    typeof value.by === "string" &&
    "at" in value &&
    typeof value.at === "string"
  );
}

/**
 * Proves the final repository has no orphaned or partially durable Claims.
 *
 * @param run - Active run after final Claims persistence.
 */
async function assertRepositoryClaimsDurable(
  run: ActiveRepositoryRun,
  excludedPages: ReadonlySet<string> = new Set(),
): Promise<void> {
  const store = new ClaimsStore(run.root);
  const currentPages = new Set(await store.discoverPages());
  const sidecarPages = await store.discoverSidecarPages();

  for (const page of sidecarPages) {
    if (!currentPages.has(page)) {
      throw new RepositoryRunError(
        "invalid_state",
        `Deleted or missing page ${page} still has a Claims sidecar; retry finish.`,
      );
    }
  }

  // The session projection is the authoritative complete Claim set after all
  // jobs and deletions. Empty sets need no verification event; every non-empty
  // set must match a durable sidecar and the final Markdown bytes exactly.
  for (const page of run.claimsRuntime.session
    .getEvidenceResourcesByPage()
    .keys()) {
    if (excludedPages.has(page)) continue;
    if (run.claimsRuntime.session.inspectClaims(page).length === 0) continue;
    if (!currentPages.has(page)) {
      throw new RepositoryRunError(
        "invalid_state",
        `Claimed page ${page} is missing; retry finish.`,
      );
    }
    await assertPageClaimsDurable(run, page, "finish");
  }
}

/**
 * Compares strings by deterministic JavaScript UTF-16 code-unit order.
 *
 * @param left - Left comparison value.
 * @param right - Right comparison value.
 * @returns Negative, zero, or positive ordering result.
 */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Compares two evidence-resource collections as deterministic sets.
 *
 * @param left - First evidence-resource collection.
 * @param right - Second evidence-resource collection.
 * @returns Whether both collections contain the same unique resources.
 */
function sameResourceSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const normalize = (values: readonly string[]) =>
    [...new Set(values)].sort(compareCodeUnits);
  const a = normalize(left);
  const b = normalize(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Deterministically finalizes a complete run and records any source drift.
 *
 * `.run.json` is removed last; every earlier failure leaves the run resumable.
 *
 * @param run - Active run whose ordered page queue is complete.
 * @returns Successful completion result after all durable gates pass.
 */
export async function finishRepositoryRun(
  run: ActiveRepositoryRun,
  signal?: AbortSignal,
): Promise<{ status: "complete"; sourceChanged?: true }> {
  const expected = stableStringify(run.state);
  const result = await withRepositoryMaintenance(run.root, signal, async () => {
    const latest = await readRepositoryRunState(run.root);
    if (
      !latest ||
      latest.runId !== run.state.runId ||
      stableStringify(latest) !== expected
    ) {
      throw new RepositoryRunError(
        "conflict",
        "The OpenWiki checkpoint changed in another session. Call openwiki_begin again.",
      );
    }
    run.state = latest;
    return finishRepositoryRunUnlocked(run, signal);
  });

  return result;
}

async function finishRepositoryRunUnlocked(
  run: ActiveRepositoryRun,
  signal?: AbortSignal,
): Promise<{ status: "complete"; sourceChanged?: true }> {
  const plan = run.state.plan;
  assertNotAborted(signal);
  if (!plan) {
    throw new RepositoryRunError(
      "invalid_state",
      "OpenWiki cannot finish before a plan is submitted.",
    );
  }
  const pending = plan.pages.filter(({ status }) => status === "pending");
  if (pending.length > 0) {
    throw new RepositoryRunError(
      "invalid_state",
      `OpenWiki cannot finish with ${pending.length} pending page job(s).`,
    );
  }

  const skippedJobs = plan.pages.filter(({ status }) => status === "skipped");
  const skippedPages = new Set([
    ...skippedJobs.map(({ path }) => path),
    ...(plan.deferredClaimPages ?? []),
  ]);
  const sourceChangedBeforeFinish = await hasRepositorySourceChanged(run);
  const producerActorsByPage = new Map<string, string>();
  for (const [page, entry] of Object.entries(
    (await readRepositoryPageManifest(run.root)).pages,
  )) {
    if (entry.completedBy && entry.completedRunId === run.state.runId) {
      producerActorsByPage.set(page, entry.completedBy);
    }
  }

  assertNotAborted(signal);
  await applyAbandonedGeneratedPageDeletions(run, plan);
  await applyPlannedDeletions(run, plan.deletePages);
  await reconcileDeletedClaimPages(run);

  assertNotAborted(signal);
  await finalizeWikiArtifacts({
    backend: run.backend,
    outputMode: "repository",
    labels: resolveIndexLabels(run.state.language),
    conceptType: resolveConceptTypeLabel(run.state.language),
    prepared: deserializePreparedWikiState(run.state.preparedWiki),
    at: run.state.startedAt,
    producerActor: run.state.actor.producerActor,
    producerActorsByPage,
    claimSources: new Map(
      [...run.claimsRuntime.session.getEvidenceResourcesByPage()].filter(
        ([page]) => !skippedPages.has(page),
      ),
    ),
  });

  await run.claimsRuntime.finalize(run.state.startedAt, skippedPages);
  await assertRepositoryClaimsDurable(run, skippedPages);
  const store = new ClaimsStore(run.root);
  const currentPages = await store.discoverPages();
  // Only pages this run actually regenerated (recorded above as
  // `producerActorsByPage`, keyed by `completedRunId === run.state.runId`)
  // may be restamped with this run's checkpoint. Every other tracked page —
  // formally skipped, left untouched because it was outside this run's plan,
  // or already durable from an earlier run — keeps its prior source checkpoint.
  // Pages changed by deterministic finalization still refresh their pageVersion,
  // so every retained manifest entry matches the final durable bytes.
  const regeneratedPages = new Set(producerActorsByPage.keys());
  const preserveSourcePages = new Set(
    currentPages
      .map((page) => normalizeWikiPagePath(page))
      .filter((page) => !regeneratedPages.has(page) && !skippedPages.has(page)),
  );
  assertNotAborted(signal);
  await replaceRepositoryPageManifest(
    run.root,
    currentPages,
    getRepositoryRunSourceCheckpoint(run.state),
    skippedPages,
    preserveSourcePages,
  );
  const sourceChanged =
    sourceChangedBeforeFinish || (await hasRepositorySourceChanged(run));
  if (skippedPages.size > 0 || sourceChanged) {
    await writeLastUpdateMetadata(
      run.state.mode,
      run.root,
      run.state.actor.metadataModel,
      "repository",
      "interrupted",
      run.state.language,
      run.state.baseGitHead ?? null,
    );
  } else {
    await persistRunMetadataIfChanged(
      run.state.mode,
      run.root,
      run.state.actor.metadataModel,
      "repository",
      run.state.beforeContentSnapshot,
      "complete",
      run.state.language,
    );
  }

  // Delete this LAST. If anything above fails, begin() can reconstruct and retry.
  assertNotAborted(signal);
  await removeRepositoryRunState(run.root);
  return sourceChanged
    ? { status: "complete", sourceChanged: true }
    : { status: "complete" };
}

/**
 * Checks whether model-visible repository source changed after planning.
 *
 * @param run - Active run carrying the source fingerprint used by its plan.
 * @returns Whether the current repository differs from the planned source.
 */
async function hasRepositorySourceChanged(
  run: ActiveRepositoryRun,
): Promise<boolean> {
  const current = await createRepositorySourceSnapshot(run.root, run.ignore);
  return current.fingerprint !== run.state.sourceFingerprint;
}

/**
 * Removes current-run pages abandoned by a superseded plan, never initial pages.
 *
 * @param run - Active replacement-plan run.
 * @param plan - Current durable replacement plan.
 */
async function applyAbandonedGeneratedPageDeletions(
  run: ActiveRepositoryRun,
  plan: NonNullable<RepositoryRunState["plan"]>,
): Promise<void> {
  const initial = new Set(run.state.initialPages);
  const planned = new Set(plan.pages.map(({ path }) => path));
  const store = new ClaimsStore(run.root);
  for (const page of await store.discoverPages()) {
    if (initial.has(page) || planned.has(page)) continue;
    const result = await run.backend.delete(page);
    if (result.error && !isNotFoundBackendError(result.error)) {
      throw new RepositoryRunError(
        "invalid_state",
        `Could not remove page abandoned by an invalidated plan ${page}: ${result.error}`,
      );
    }
    await run.claimsRuntime.session.recordDeletion(page);
  }
}

/**
 * Applies the replacement plan's explicit existing-page deletion set.
 *
 * @param run - Active run owning the deletion operation.
 * @param pages - Canonical pages explicitly selected for deletion.
 */
async function applyPlannedDeletions(
  run: ActiveRepositoryRun,
  pages: readonly string[],
): Promise<void> {
  for (const page of pages) {
    const result = await run.backend.delete(page);
    if (result.error && !isNotFoundBackendError(result.error)) {
      throw new RepositoryRunError(
        "invalid_state",
        `Could not delete planned OpenWiki page ${page}: ${result.error}`,
      );
    }
    await run.claimsRuntime.session.recordDeletion(page);
  }
}

/**
 * Records deletions for Claims sidecars whose Markdown pages no longer exist.
 *
 * @param run - Active run whose final page/sidecar inventory is reconciled.
 */
async function reconcileDeletedClaimPages(
  run: ActiveRepositoryRun,
): Promise<void> {
  const store = new ClaimsStore(run.root);
  const currentPages = new Set(await store.discoverPages());
  for (const page of await store.discoverSidecarPages()) {
    if (!currentPages.has(page)) {
      await run.claimsRuntime.session.recordDeletion(page);
    }
  }
}
