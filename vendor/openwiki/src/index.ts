import type { ZodType } from "zod";
import { HostIntegrationError } from "./integrations/core/errors.js";
import {
  canonicalizeRepositoryRoot,
  resolveRepositoryRoot,
} from "./integrations/core/repository-root.js";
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

/** Host context supplied by the explicitly activated Eval bridge. */
export interface OpenWikiSessionContext {
  cwd: string;
  signal?: AbortSignal;
  approve?: (scope: OpenWikiApprovalScope) => Promise<void>;
  [key: string]: unknown;
}

/** Exact host-approved folders for one operation, resolved before execution. */
export interface OpenWikiApprovalScope {
  roots: readonly string[];
  kind: "read" | "write";
  recursive?: boolean;
  wiki?: string;
}

/** Structured, tool-free access to the embedded OpenWiki core. */
export interface OpenWikiSession {
  execute(
    operation: string,
    input: unknown,
    context: OpenWikiSessionContext,
  ): Promise<unknown>;
}

/** One actual dispatch entry: strict parse, one handler call, one read/write classification. */
interface CoreOperation {
  kind: "read" | "write";
  parse(input: unknown, root: string): unknown;
  run(
    parsed: unknown,
    root: string,
    context: OpenWikiSessionContext,
    scope: OpenWikiApprovalScope,
  ): Promise<unknown>;
}

/** Builds the dispatch from the vendored tools; no session state or filesystem work. */
function createCoreOperations(manager: HostSessionManager): Map<string, CoreOperation> {
  const operations = new Map<string, CoreOperation>();
  for (const tool of manager.tools()) {
    const rooted = schemaAcceptsRoot(tool.schema);
    operations.set(tool.name, {
      kind: tool.kind,
      parse: (input, root) =>
        rooted ? parseWithRoot(tool.schema, input, root) : tool.schema.parse(input),
      run: (parsed, root, context, scope) =>
        tool.handle(parsed, {
          signal: context.signal,
          expectedRoot: root,
          expectedRoots: scope.roots,
          expectedWiki: scope.wiki,
        }),
    });
  }
  operations.set("openwiki_source_paths", {
    kind: "read",
    parse: (input, root) => parseWithRoot(SourcePathsInput, input, root),
    run: (parsed, root) => listSourcePaths(root, parsed as SourcePathsRequest),
  });
  operations.set("openwiki_read_source", {
    kind: "read",
    parse: (input, root) => parseWithRoot(ReadSourceInput, input, root),
    run: (parsed, root) => readSourceFile(root, parsed as ReadSourceRequest),
  });
  operations.set("openwiki_changed_paths", {
    kind: "read",
    parse: input => ChangedPathsInput.parse(input),
    run: (parsed, root) => changedPathsForRun(root, parsed as ChangedPathsRequest),
  });
  return operations;
}

/**
 * Names and write classification are projections of that one dispatch table,
 * never parallel hand-maintained registries.
 */
const definitions = createCoreOperations(HostSessionManager.create({ host: "omp" }));

export const OPENWIKI_OPERATIONS: readonly string[] = Object.freeze([...definitions.keys()]);
export const OPENWIKI_WRITE_OPERATIONS: ReadonlySet<string> = new Set(
  [...definitions].filter(([, operation]) => operation.kind === "write").map(([name]) => name),
);
export type OpenWikiOperation = (typeof OPENWIKI_OPERATIONS)[number];

/** Creates one tool-free OpenWiki core session. */
export function createOpenWikiSession(): OpenWikiSession {
  return new EmbeddedOpenWikiSession();
}

class EmbeddedOpenWikiSession implements OpenWikiSession {
  readonly #manager = HostSessionManager.create({ host: "omp" });
  readonly #operations = createCoreOperations(this.#manager);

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

    const coreOperation = this.#operations.get(operation);
    if (!coreOperation) {
      throw new HostIntegrationError(
        "invalid_input",
        `Unsupported OpenWiki operation: ${operation}`,
      );
    }

    // The invocation's root is resolved once here and injected into rooted
    // schemas; handlers receive it as already authorized and never resolve it
    // again. An explicitly supplied path is still canonicalized and confined.
    const sessionRoot = await resolveRepositoryRoot(context.cwd);
    const parsed = coreOperation.parse(input, sessionRoot);
    const parsedRoot = readString(parsed, "root");
    const targetRoot =
      parsedRoot === undefined || parsedRoot === sessionRoot
        ? sessionRoot
        : await resolveRepositoryRoot(parsedRoot);
    if (targetRoot !== sessionRoot) {
      throw new HostIntegrationError(
        "invalid_input",
        "The OpenWiki operation must target the repository authorized by this invocation.",
      );
    }

    const scope = await approvalScope(operation, sessionRoot, parsed, coreOperation.kind);
    if (scope.roots.some(root => root !== sessionRoot) && !context.approve) {
      throw new HostIntegrationError(
        "invalid_input",
        "Host approval is required before reading a linked Wiki member outside this invocation's repository.",
      );
    }
    if (context.approve) await context.approve(scope);
    context.signal?.throwIfAborted();

    return coreOperation.run(parsed, targetRoot, context, scope);
  }
}

/** Adds the one canonical host root only to schemas that declare a root. */
function parseWithRoot(schema: ZodType, input: unknown, root: string): unknown {
  if (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    !Object.hasOwn(input, "root")
  ) {
    return schema.parse({ ...input, root });
  }
  return schema.parse(input);
}

function schemaAcceptsRoot(schema: ZodType): boolean {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape;
  return shape !== undefined && Object.hasOwn(shape, "root");
}

/**
 * Resolves the real folders an operation may touch using the same upstream
 * workspace selection used by execution, so approval and scan cannot diverge.
 */
async function approvalScope(
  name: string,
  root: string,
  input: unknown,
  kind: "read" | "write",
): Promise<OpenWikiApprovalScope> {
  if (name === "openwiki_search") {
    const scope = await resolveWikiSearchScope(
      root,
      readString(input, "workspace")?.trim(),
    );
    if (scope.status === "ready") {
      const roots = await Promise.all(
        scope.wikis.map(wiki => canonicalizeRepositoryRoot(wiki.root)),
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
      roots: [await canonicalizeRepositoryRoot(selected.root)],
      kind: "read",
      recursive: true,
      wiki: selected.id,
    };
  }
  return { roots: [root], kind, recursive: true };
}

function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : undefined;
}
