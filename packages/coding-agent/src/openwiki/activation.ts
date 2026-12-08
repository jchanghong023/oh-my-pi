/**
 * User-invocation binding for the bundled OpenWiki skill.
 *
 * A grant exists only while the user's explicit `/skill:openwiki` submission is current in one
 * AgentSession. The opaque token is embedded in that submission's skill prompt; it is checked
 * against the session identity, prompt generation, delivery ownership and the live user message.
 * The target root is chosen by the user's own `--repo` argument, never by a model-supplied payload.
 * No token is registered as a model tool and child sessions have their own identity.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { normalizePathForComparison, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import { releasePageGrantsForOwner } from "./core";

export const OPENWIKI_SKILL_NAME = "openwiki";
export const BUNDLED_OPENWIKI_PROVIDER = "bundled-openwiki";
export const OPENWIKI_TOKEN_PLACEHOLDER = "{{OPENWIKI_TOKEN}}";

/** Enumerable so a queued skill prompt's details spread carries it; JSON persistence ignores symbols. */
export const OPENWIKI_TOKEN_KEY = Symbol("omp.openwiki.token");

export const OPENWIKI_OPERATIONS = [
	"openwiki_list_workspaces",
	"openwiki_list_wikis",
	"openwiki_search",
	"openwiki_read",
	"openwiki_source_paths",
	"openwiki_read_source",
	"openwiki_changed_paths",
	"openwiki_begin",
	"openwiki_submit_plan",
	"openwiki_next_page",
	"openwiki_inspect_page_claims",
	"openwiki_submit_page",
	"openwiki_finish",
] as const;

export type OpenWikiOperation = (typeof OPENWIKI_OPERATIONS)[number];

const OPERATIONS = new Set<string>(OPENWIKI_OPERATIONS);

export function isOpenWikiOperation(op: string): op is OpenWikiOperation {
	return OPERATIONS.has(op);
}

export interface OpenWikiActivation {
	readonly token: string;
	readonly sessionId: string;
	/** Session cwd; relative paths resolve against it. */
	readonly cwd: string;
	/** Host-trusted, canonical target root selected by the user, passed as Core's context.cwd. */
	root: string;
	readonly skillPath: string;
	readonly generation: number;
	/** The live details object stamped with {@link OPENWIKI_TOKEN_KEY}. */
	details: object | undefined;
	/** Set when the invoking submission is actually delivered to the agent. */
	delivered: boolean;
	/** Run identity captured from `openwiki_begin`. */
	runId: string | undefined;
	/** Pending job identity captured from `openwiki_next_page`. */
	jobId: string | undefined;
	/** Durable logical Wiki page key (`/openwiki/...`) for the pending job. */
	pageKey: string | undefined;
	/** Canonical assigned page from `openwiki_next_page`, absolute and inside the Wiki root. */
	assignedPage: string | undefined;
}

const bySession = new Map<string, OpenWikiActivation>();
const byToken = new Map<string, OpenWikiActivation>();

export interface StartOpenWikiActivationOptions {
	readonly sessionId: string;
	readonly cwd: string;
	readonly skillPath: string;
	readonly generation: number;
	/** Absolute target chosen by the user's own `--repo <path>` args, never by the model. */
	readonly root?: string;
}

/**
 * Parse only the `--repo` option value. Ordinary task prose (including apostrophes) is never
 * shell-parsed; an unquoted Windows path keeps its backslashes.
 */
export function selectOpenWikiRoot(args: string, cwd: string): { root: string | undefined; error?: string } {
	const match = /(?:^|\s)--repo(?:=|\s+)([\s\S]*)$/.exec(args);
	if (!match) return { root: undefined };
	const rest = match[1]!.trimStart();
	if (!rest) return { root: undefined, error: "--repo needs a path; quote paths containing spaces." };
	let value: string;
	if (rest[0] === '"' || rest[0] === "'") {
		const quote = rest[0];
		const end = rest.indexOf(quote, 1);
		if (end < 0) return { root: undefined, error: "Invalid --repo quoting in the /skill:openwiki invocation." };
		value = rest.slice(1, end);
	} else {
		const end = rest.search(/\s/);
		value = end < 0 ? rest : rest.slice(0, end);
	}
	if (!value) return { root: undefined, error: "--repo needs a path." };
	return { root: path.resolve(cwd, value) };
}

export function startOpenWikiActivation(options: StartOpenWikiActivationOptions): string {
	clearOpenWikiActivation(options.sessionId);
	const token = randomUUID();
	const activation: OpenWikiActivation = {
		token,
		sessionId: options.sessionId,
		cwd: path.resolve(options.cwd),
		root: path.resolve(options.root ?? options.cwd),
		skillPath: options.skillPath,
		generation: options.generation,
		details: undefined,
		delivered: false,
		runId: undefined,
		jobId: undefined,
		pageKey: undefined,
		assignedPage: undefined,
	};
	bySession.set(options.sessionId, activation);
	byToken.set(token, activation);
	return token;
}

/** Stamp the actual delivered message; queued skills clone their details before delivery. */
export function bindOpenWikiDetails(sessionId: string, details: unknown): void {
	if (!details || typeof details !== "object") return;
	const activation = bySession.get(sessionId);
	if (!activation) return;
	Object.defineProperty(details, OPENWIKI_TOKEN_KEY, {
		value: activation.token,
		enumerable: true,
		configurable: true,
	});
	activation.details = details;
}

export function markOpenWikiDelivered(details: unknown): void {
	if (!details || typeof details !== "object") return;
	const token = (details as Record<symbol, unknown>)[OPENWIKI_TOKEN_KEY];
	if (typeof token !== "string") return;
	const activation = byToken.get(token);
	if (!activation) return;
	if (activation.delivered) {
		clearOpenWikiActivation(activation.sessionId);
		return;
	}
	activation.delivered = true;
}

/** Claim only an already-stamped OpenWiki message; unrelated custom notices are ignored. */
export function deliverOpenWikiMessage(sessionId: string, details: unknown): void {
	if (!details || typeof details !== "object") return;
	const token = (details as Record<symbol, unknown>)[OPENWIKI_TOKEN_KEY];
	if (typeof token !== "string") return;
	const activation = byToken.get(token);
	if (activation?.sessionId !== sessionId) return;
	activation.details = details;
	markOpenWikiDelivered(details);
}

export function getOpenWikiActivationBySession(sessionId: string): OpenWikiActivation | undefined {
	return bySession.get(sessionId);
}

export function resolveOpenWikiToken(token: unknown, sessionId: string): OpenWikiActivation | undefined {
	if (typeof token !== "string") return undefined;
	const activation = byToken.get(token);
	return activation?.sessionId === sessionId ? activation : undefined;
}

/** Explicit `undefined` clears a field; an omitted field leaves it untouched. */
export function updateOpenWikiScope(
	token: string,
	scope: Partial<Pick<OpenWikiActivation, "root" | "runId" | "jobId" | "pageKey" | "assignedPage">>,
): void {
	const activation = byToken.get(token);
	if (!activation) return;
	if (Object.hasOwn(scope, "root")) activation.root = scope.root!;
	if (Object.hasOwn(scope, "runId")) activation.runId = scope.runId!;
	if (Object.hasOwn(scope, "jobId")) activation.jobId = scope.jobId!;
	if (Object.hasOwn(scope, "pageKey")) activation.pageKey = scope.pageKey!;
	if (Object.hasOwn(scope, "assignedPage")) activation.assignedPage = scope.assignedPage!;
}

export function clearOpenWikiActivation(sessionId: string): void {
	const activation = bySession.get(sessionId);
	if (!activation) return;
	releasePageGrantsForOwner(activation.token);
	bySession.delete(sessionId);
	byToken.delete(activation.token);
}

/** True when a model-supplied root matches the user-selected grant root. */
export function isSelectedOpenWikiRoot(root: unknown, activation: OpenWikiActivation): boolean {
	if (typeof root !== "string" || !root.trim()) return false;
	return (
		normalizePathForComparison(path.resolve(activation.cwd, root)) ===
		normalizePathForComparison(path.resolve(activation.root))
	);
}

/** Resolve symlinks/junctions of the deepest existing ancestor, then re-append the missing tail. */
export async function canonicalOpenWikiPath(target: string): Promise<string> {
	const absolute = path.resolve(target);
	const tail: string[] = [];
	let candidate = absolute;
	for (;;) {
		try {
			const real = await fs.realpath(candidate);
			return normalizePathForComparison(path.join(real, ...tail));
		} catch {
			const parent = path.dirname(candidate);
			if (parent === candidate) return normalizePathForComparison(absolute);
			tail.unshift(path.basename(candidate));
			candidate = parent;
		}
	}
}

export interface OpenWikiPageWriteScope {
	/** Lease-backed write for the currently assigned page, supplied by Core. */
	readonly write: (write: () => Promise<void>) => Promise<void>;
}

export interface OpenWikiToolGuard {
	/** Session cwd, canonicalized. */
	readonly cwd: string;
	/** User-selected canonical repo root from the invocation. */
	readonly root: string | undefined;
	/** Canonical assigned page; the only generic read/write target permitted while active. */
	readonly assignedPage: string | undefined;
	/** Present only while a pending page job holds the lease. */
	readonly pageWrite: OpenWikiPageWriteScope | undefined;
}

async function canonicalAssignedWikiPage(
	root: string | undefined,
	assigned: string | undefined,
): Promise<string | undefined> {
	if (!root || !assigned) return undefined;
	const repo = await canonicalOpenWikiPath(root);
	const wikiRoot = normalizePathForComparison(path.join(repo, "openwiki"));
	const page = await canonicalOpenWikiPath(assigned);
	const relative = relativePathWithinNormalizedRoot(wikiRoot, page);
	if (relative === null || relative === "") {
		throw new ToolError("OpenWiki assigned page resolves outside the repository Wiki location.");
	}
	return page;
}
export async function toolGuardFor(
	activation: OpenWikiActivation,
	pageWrite?: OpenWikiPageWriteScope,
): Promise<OpenWikiToolGuard> {
	const root = activation.root ? await canonicalOpenWikiPath(activation.root) : undefined;
	return {
		cwd: await canonicalOpenWikiPath(activation.cwd),
		root,
		assignedPage: await canonicalAssignedWikiPage(root, activation.assignedPage),
		pageWrite,
	};
}

/**
 * Fail closed: while an OpenWiki invocation is active, no generic path may be read or written
 * except the canonical assigned page. The canonical check resolves symlinks/junctions and, for a
 * new page, its deepest existing ancestor.
 */
export async function guardOpenWikiPath(
	guard: OpenWikiToolGuard,
	target: unknown,
	kind: "read" | "write",
): Promise<void> {
	if (Array.isArray(target)) {
		for (const item of target) await guardOpenWikiPath(guard, item, kind);
		return;
	}
	if (typeof target !== "string" || !target.trim()) return;
	const value = target.trim();
	if (value.includes("://")) {
		throw new ToolError(`OpenWiki is active: use the scoped bridge, not an internal URL, for ${kind} access.`);
	}
	const canonical = await canonicalOpenWikiPath(path.resolve(guard.cwd, value));
	const page = await canonicalAssignedWikiPage(guard.root, guard.assignedPage);
	if (page && canonical === page) return;
	throw new ToolError(
		`OpenWiki is active: ${kind} of ${value} is not allowed. Use openwiki_source_paths/openwiki_read_source/openwiki_read through the scoped bridge${page ? " or the assigned page" : ""}.`,
	);
}

export function guardOpenWikiShell(guard: OpenWikiToolGuard): void {
	throw new ToolError(
		`OpenWiki is active: shell commands cannot read repository source or bypass .openwikiignore. Use the scoped bridge (cwd ${guard.cwd}).`,
	);
}
