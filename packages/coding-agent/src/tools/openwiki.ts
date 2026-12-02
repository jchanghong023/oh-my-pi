import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { Static, TSchema } from "@oh-my-pi/pi-ai";
import { isRecord, prompt, sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import { getOpenWikiConfigDirectory } from "../openwiki/home";
import type { OpenWikiVendor } from "../openwiki/vendor-contract";
import { loadOpenWikiVendor } from "../openwiki/vendor-loader";
import wikisDescription from "../prompts/tools/openwiki-list-wikis.md" with { type: "text" };
import workspacesDescription from "../prompts/tools/openwiki-list-workspaces.md" with { type: "text" };
import readDescription from "../prompts/tools/openwiki-read.md" with { type: "text" };
import searchDescription from "../prompts/tools/openwiki-search.md" with { type: "text" };
import type { Tool, ToolSession } from ".";
import { approvalCacheKeyForPath, approvalDirectoryKey } from "./approval-cache";
import { getToolApprovalScope } from "./approval-scope";
import { approvalTreeSearchKey } from "./approval-targets";
import { OPTIONAL_BUILTIN_TOOL_NAMES } from "./builtin-names";
import { cfgOpenWikiToolsEnabled } from "./settings";
import { ToolError } from "./tool-errors";

/**
 * Read-only OpenWiki query surface. The host wires these names through its own
 * opt-in lifecycle; the tools never initialize authentication themselves. The
 * names live in the lightweight built-in catalog so CLI/advisor validation
 * shares one source without adding them to the upstream-documented list.
 */
export const OPENWIKI_QUERY_NAMES = OPTIONAL_BUILTIN_TOOL_NAMES;

export type OpenWikiQueryName = (typeof OPENWIKI_QUERY_NAMES)[number];

export const OPENWIKI_QUERY_SUMMARIES: Record<OpenWikiQueryName, string> = {
	openwiki_search: "Search existing repository OpenWiki sections",
	openwiki_read: "Read complete sections from a repository OpenWiki",
	openwiki_list_workspaces: "List workspaces containing a repository OpenWiki",
	openwiki_list_wikis: "List repository wikis in an OpenWiki workspace",
};

const searchSchema = type({
	query: type("string").describe("Repository question or concept; non-empty after trimming, at most 2000 characters"),
	"paths?": type("string[]").describe(
		"Up to 20 repository-relative source paths, at most 500 characters each; no globs or '..'. Ranking hints only, not filters",
	),
	"limit?": type("number").describe("Integer from 1 to 20; maximum ranked results, default 5"),
	"workspace?": type("string").describe(
		"Workspace ID or unique name, non-empty and at most 80 characters; omit for automatic selection. Use a returned choice when status is workspace_required",
	),
	"+": "reject",
});
const readSchema = type({
	page: type("string").describe(
		"Markdown path before '#' in one results[].ref[] string, e.g. openwiki/architecture/jobs.md; no anchor, at most 1000 characters",
	),
	sections: type("string[]").describe(
		"Array of 1–20 exact anchors after '#' in refs for the same page, e.g. ['retry-control']; no page paths or heading titles, at most 500 characters each",
	),
	"wiki?": type("string").describe(
		"Copy the selected search result's wiki ID when present; omit when absent (current repository). Not a page path or workspace ID; at most 64 characters",
	),
	"+": "reject",
});
const workspacesSchema = type({
	"wiki?": type("string").describe("Known reachable wiki ID; omit for the current repository"),
	"+": "reject",
});
const wikisSchema = type({
	workspace: type("string").describe("Workspace ID or unique name returned by openwiki_list_workspaces"),
	"+": "reject",
});

type Query =
	| { kind: "search"; params: typeof searchSchema.infer }
	| { kind: "read"; params: typeof readSchema.infer }
	| { kind: "workspaces"; params: typeof workspacesSchema.infer }
	| { kind: "wikis"; params: typeof wikisSchema.infer };

type PropertySchema = { key: PropertyKey; value: { description?: string } };
type ValidationIssue = { path?: readonly PropertyKey[]; message?: string };

/**
 * The vendor's caller-safe workspace errors still name its standalone `openwiki
 * link` command, which OMP does not ship. Rewrite only the two stable registry
 * repairs from vendor/openwiki/src/linking/wiki-workspaces.ts; every other
 * vendor message already gives bounded guidance. Keep the registry location
 * relative so the host never discloses absolute roots.
 */
const WORKSPACE_REPAIR_MESSAGES: ReadonlyMap<string, string> = new Map([
	[
		"The wiki-workspaces.json file is invalid. Fix or remove it, then rerun openwiki link.",
		"The OpenWiki workspace registry (`openwiki/wiki-workspaces.json` under the OMP agent directory) is invalid. Repair or remove that file, then retry.",
	],
	[
		"A selected workspace contains an unavailable repository wiki. Repair it with openwiki link.",
		"A selected OpenWiki workspace references a repository wiki that is unavailable. Run `omp openwiki code --init` in that repository to regenerate its wiki, or remove the stale entry from `openwiki/wiki-workspaces.json` under the OMP agent directory, then retry.",
	],
]);

function workspaceRepairMessage(message: string): string {
	return WORKSPACE_REPAIR_MESSAGES.get(message) ?? message;
}

/**
 * Vendor input schemas report failures with a Zod-like `issues` array. Read it
 * structurally so the host does not depend on the vendor's validation library.
 */
function validationIssues(error: Error): readonly ValidationIssue[] | undefined {
	const issues = (error as { issues?: unknown }).issues;
	return Array.isArray(issues) ? (issues as readonly ValidationIssue[]) : undefined;
}

function formatValidationError(error: Error, schema: { props: readonly PropertySchema[] }): string {
	const issues = validationIssues(error);
	if (!issues) return error.message;
	const lines = issues.map(issue => {
		const field = issue.path?.length ? issue.path.map(String).join(".") : "value";
		return `${field}: ${issue.message ?? "invalid value"}`;
	});
	for (const property of schema.props) {
		const key = String(property.key);
		if (issues.some(issue => issue.path?.[0] === property.key)) {
			const description = property.value.description;
			if (description) lines.push(`${key}: ${description}`);
		}
	}
	return lines.join("\n");
}

type WikiApprovalTarget = { path: string; key: string; recursive?: true };
type PreparedQuery = {
	targets: readonly WikiApprovalTarget[];
	run(): Promise<unknown>;
};

function wikiApprovalTarget(absolutePath: string, recursive?: true): WikiApprovalTarget {
	return recursive
		? { path: absolutePath, key: approvalTreeSearchKey(approvalDirectoryKey(absolutePath)), recursive }
		: { path: absolutePath, key: approvalCacheKeyForPath(absolutePath) };
}

function assertToolsEnabled(session: ToolSession): void {
	if (!cfgOpenWikiToolsEnabled.get(session.settings)) {
		throw new ToolError("invalid_state: OpenWiki query tools are disabled (openwiki.tools.enabled).");
	}
}

async function preparePinnedQuery(
	vendor: OpenWikiVendor,
	configDirectory: string,
	signal: AbortSignal | undefined,
	prepare: (options: { configDirectory: string }) => Promise<PreparedQuery>,
): Promise<PreparedQuery & { directory: TempDir }> {
	// Retrieval resolves the registry again internally. Use the same private snapshot for
	// resolution and retrieval so a registry edit while approval is pending cannot retarget it.
	const snapshot = await vendor.readWikiWorkspaceRegistry({ configDirectory });
	signal?.throwIfAborted();
	const directory = await TempDir.create("@omp-openwiki-approval-");
	try {
		await fs.writeFile(directory.join(vendor.WIKI_WORKSPACES_FILE), JSON.stringify(snapshot), { mode: 0o600 });
		signal?.throwIfAborted();
		const prepared = await prepare({ configDirectory: directory.path() });
		signal?.throwIfAborted();
		return { ...prepared, directory };
	} catch (error) {
		await directory.remove();
		throw error;
	}
}

async function prepareQuery(
	session: ToolSession,
	query: Query,
	signal?: AbortSignal,
): Promise<PreparedQuery & { directory?: TempDir }> {
	signal?.throwIfAborted();
	assertToolsEnabled(session);
	const configDirectory = getOpenWikiConfigDirectory(session.settings.getAgentDir());
	const vendor = await loadOpenWikiVendor();
	const root = await vendor.resolveRepositoryRoot(path.resolve(session.cwd));
	signal?.throwIfAborted();
	const options = { configDirectory };
	const registryTarget = () => wikiApprovalTarget(path.join(configDirectory, vendor.WIKI_WORKSPACES_FILE));
	const input = { ...query.params, root };
	if (query.kind === "workspaces") {
		const request = vendor.ListWorkspacesInput.parse(input);
		return { targets: [registryTarget()], run: () => vendor.listWikiWorkspaces(root, request.wiki, options) };
	}
	if (query.kind === "wikis") {
		const request = vendor.ListWikisInput.parse(input);
		return { targets: [registryTarget()], run: () => vendor.listWorkspaceWikis(root, request.workspace, options) };
	}
	if (query.kind === "search" || !query.params.wiki) {
		const wiki = await fs.stat(path.join(root, "openwiki")).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (!wiki?.isDirectory()) {
			throw new ToolError(
				"invalid_state: This repository has no OpenWiki directory. Run `omp openwiki code --init` to generate one.",
			);
		}
	}

	if (query.kind === "search") {
		const request = vendor.SearchInput.parse(input);
		return preparePinnedQuery(vendor, configDirectory, signal, async pinned => {
			const scope = await vendor.resolveWikiSearchScope(root, request.workspace, pinned);
			if (scope.status === "ready" && scope.wikis.length === 0) {
				throw new ToolError("invalid_state: Could not determine the OpenWiki search scope.");
			}
			return {
				targets:
					scope.status === "ready"
						? scope.wikis.map(wiki => wikiApprovalTarget(path.join(wiki.root, "openwiki"), true))
						: [registryTarget()],
				run: () => vendor.searchWiki(root, request, pinned),
			};
		});
	}

	const request = vendor.ReadInput.parse(input);
	let page: string;
	try {
		page = vendor.normalizeWikiPagePath(request.page);
	} catch {
		throw new ToolError("invalid_input: Use a readable Markdown page from openwiki_search, without its anchor.");
	}
	if (page.split("/").some(segment => segment.startsWith("."))) {
		throw new ToolError("invalid_input: Hidden OpenWiki pages are not readable.");
	}
	const read = (wikiRoot: string, storage: { configDirectory: string }): PreparedQuery => ({
		targets: [wikiApprovalTarget(path.join(wikiRoot, page.slice(1)))],
		run: () => vendor.readWikiSections(root, request, storage),
	});
	if (!request.wiki) return read(root, options);
	return preparePinnedQuery(vendor, configDirectory, signal, async pinned => {
		const wiki = await vendor.resolveReadableWiki(root, request.wiki, pinned);
		return read(wiki.root, pinned);
	});
}

function rethrowQueryError(error: unknown, query: Query, signal?: AbortSignal): never {
	if (signal?.aborted || !(error instanceof Error) || error instanceof ToolError) throw error;
	if (validationIssues(error) && (query.kind === "search" || query.kind === "read")) {
		const schema = query.kind === "search" ? searchSchema : readSchema;
		throw new ToolError(`invalid_input: ${formatValidationError(error, schema)}`);
	}
	if (validationIssues(error) || error.name === "WikiRetrievalError") {
		throw new ToolError(`invalid_input: ${error.message}`);
	}
	if (error.name === "ClaimsPageMissingError") {
		throw new ToolError(
			`invalid_input: ${error.message}. Search again with openwiki_search; use the page before '#' in a returned ref and preserve its wiki ID when present.`,
		);
	}
	if (error.name === "WikiWorkspaceError") {
		throw new ToolError(`invalid_state: ${workspaceRepairMessage(error.message)}`);
	}
	if (error.name.startsWith("Claims")) {
		throw new ToolError(`invalid_state: ${error.message}`);
	}
	if (error.name === "HostIntegrationError" && "code" in error) {
		throw new ToolError(`${String(error.code)}: ${error.message}`);
	}
	throw error;
}

abstract class OpenWikiQueryTool<T extends TSchema, Name extends OpenWikiQueryName> implements AgentTool<T> {
	readonly approval = "read" as const;
	readonly loadMode = "discoverable" as const;
	readonly strict = true;
	readonly summary: string;
	readonly description: string;
	readonly #bindings = new WeakMap<object, PreparedQuery & { args: unknown; keys: readonly string[] }>();

	constructor(
		private readonly session: ToolSession,
		readonly name: Name,
		readonly label: string,
		readonly parameters: T,
		description: string,
	) {
		this.summary = OPENWIKI_QUERY_SUMMARIES[name];
		this.description = prompt.render(description);
	}

	abstract query(params: Static<T>): Query;

	readonly bindApprovalTargets = async (args: unknown, signal?: AbortSignal): Promise<AsyncDisposable> => {
		const scope = getToolApprovalScope();
		if (!scope || !isRecord(args)) throw new ToolError("invalid_state: OpenWiki approval scope is unavailable.");
		const query = this.query(args as Static<T>);
		try {
			const prepared = await prepareQuery(this.session, query, signal);
			this.#bindings.set(scope, { ...prepared, args, keys: prepared.targets.map(target => target.key) });
			return {
				[Symbol.asyncDispose]: async () => {
					this.#bindings.delete(scope);
					await prepared.directory?.remove();
				},
			};
		} catch (error) {
			rethrowQueryError(error, query, signal);
		}
	};

	#bindingFor(args: unknown) {
		const scope = getToolApprovalScope();
		const binding = scope && this.#bindings.get(scope);
		return binding && binding.args === args ? binding : undefined;
	}

	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => this.#bindingFor(args)?.keys;

	readonly formatApprovalDetails = (args: unknown): string[] | undefined =>
		this.#bindingFor(args)?.targets.map(
			target => `${target.recursive ? "Search tree" : "Read"}: ${sanitizeText(target.path)}`,
		);

	async execute(
		_id: string,
		params: Static<T>,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback,
		_context?: AgentToolContext,
	) {
		signal?.throwIfAborted();
		assertToolsEnabled(this.session);
		const binding = this.#bindingFor(params);
		if (!binding) throw new ToolError("invalid_state: OpenWiki query targets have not been approved.");
		if (binding.targets.some(target => wikiApprovalTarget(target.path, target.recursive).key !== target.key)) {
			throw new ToolError("invalid_state: OpenWiki query targets changed during approval.");
		}
		try {
			const result = await binding.run();
			signal?.throwIfAborted();
			return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
		} catch (error) {
			rethrowQueryError(error, this.query(params), signal);
		}
	}
}

class OpenWikiSearchTool extends OpenWikiQueryTool<typeof searchSchema, "openwiki_search"> {
	constructor(session: ToolSession) {
		super(session, "openwiki_search", "OpenWiki Search", searchSchema, searchDescription);
	}
	query(params: typeof searchSchema.infer): Query {
		return { kind: "search", params };
	}
}

class OpenWikiReadTool extends OpenWikiQueryTool<typeof readSchema, "openwiki_read"> {
	constructor(session: ToolSession) {
		super(session, "openwiki_read", "OpenWiki Read", readSchema, readDescription);
	}
	query(params: typeof readSchema.infer): Query {
		return { kind: "read", params };
	}
}

class OpenWikiListWorkspacesTool extends OpenWikiQueryTool<typeof workspacesSchema, "openwiki_list_workspaces"> {
	constructor(session: ToolSession) {
		super(session, "openwiki_list_workspaces", "OpenWiki Workspaces", workspacesSchema, workspacesDescription);
	}
	query(params: typeof workspacesSchema.infer): Query {
		return { kind: "workspaces", params };
	}
}

class OpenWikiListWikisTool extends OpenWikiQueryTool<typeof wikisSchema, "openwiki_list_wikis"> {
	constructor(session: ToolSession) {
		super(session, "openwiki_list_wikis", "OpenWiki Wikis", wikisSchema, wikisDescription);
	}
	query(params: typeof wikisSchema.infer): Query {
		return { kind: "wikis", params };
	}
}

/**
 * Factories keyed by their model-facing names, for the host's opt-in registration.
 * Each returns null while `openwiki.tools.enabled` is off so a caller that builds
 * from `BUILTIN_TOOLS` directly (the advisor roster) cannot observe an opt-out
 * tool; a tool retained across a settings toggle is still refused at execution.
 */
export const OPENWIKI_QUERY_TOOLS: Record<OpenWikiQueryName, (session: ToolSession) => Tool | null> = {
	openwiki_search: session => (cfgOpenWikiToolsEnabled.get(session.settings) ? new OpenWikiSearchTool(session) : null),
	openwiki_read: session => (cfgOpenWikiToolsEnabled.get(session.settings) ? new OpenWikiReadTool(session) : null),
	openwiki_list_workspaces: session =>
		cfgOpenWikiToolsEnabled.get(session.settings) ? new OpenWikiListWorkspacesTool(session) : null,
	openwiki_list_wikis: session =>
		cfgOpenWikiToolsEnabled.get(session.settings) ? new OpenWikiListWikisTool(session) : null,
};
