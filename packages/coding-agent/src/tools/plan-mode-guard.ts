import { lstatSync, realpathSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import { isDocumentWorkMode } from "../work-modes/definitions";
import type { ToolSession } from ".";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";
import { resolveToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";

type DocumentMode = "requirements" | "solution";

export interface DocumentWriteScope {
	mode: DocumentMode;
	/** Null when the mode is active but its write root cannot safely be used. */
	root: string | null;
}

const DOCUMENT_WRITE_ERRORS: Record<DocumentMode, string> = {
	requirements:
		"Requirements mode: only creating or updating the project's docs/areq/<ir-id>/requirements.md files is allowed.",
	solution:
		"Solution mode: only creating or updating docs/areq/<ir-id>/sr-dependencies.json or an allowed document (proposal.md, design.md, tasks.md, test-plan.md, spec.md) under docs/areq/<ir-id>/<sr-id>/ is allowed.",
};
/** Refusal shared with other tools that would mutate the working tree in plan mode. */
export const PLAN_MODE_READ_ONLY_ERROR =
	"Plan mode: the working tree is read-only. Write your plan to a local://<slug>-plan.md file instead.";

const SR_DOCUMENTS = new Set(["proposal.md", "design.md", "tasks.md", "test-plan.md", "spec.md"]);

export function documentWriteError(mode: DocumentMode): string {
	return DOCUMENT_WRITE_ERRORS[mode];
}

export function getDocumentMode(session: Pick<ToolSession, "getVibeModeState">): DocumentMode | undefined {
	const state = session.getVibeModeState?.();
	return state?.enabled && isDocumentWorkMode(state.workModeId) ? state.workModeId : undefined;
}

export function isDocumentMode(session: Pick<ToolSession, "getVibeModeState">): boolean {
	return getDocumentMode(session) !== undefined;
}

/** Match the native document guard: fold separators and ASCII case only on Windows. */
function documentPathKey(value: string): string {
	return process.platform === "win32"
		? value.replaceAll("/", "\\").replace(/[A-Z]+/g, letters => letters.toLowerCase())
		: value;
}

function equalWin32(left: string, right: string): boolean {
	return documentPathKey(left) === documentPathKey(right);
}

function resolveDocumentWriteRoot(cwd: string): string | null {
	try {
		const canonicalCwd = realpathSync(cwd);
		const gitRoot = vcs.gitInfo(canonicalCwd)?.repoRoot;
		const docs = path.join(gitRoot && gitRoot !== canonicalCwd ? realpathSync(gitRoot) : canonicalCwd, "docs");
		const root = path.join(docs, "areq");
		try {
			// Reject a linked parent even if areq does not exist yet.
			if (!lstatSync(docs).isDirectory()) return null;
			// Never adopt a symlink or junction as the writable root itself.
			return lstatSync(root).isDirectory() && equalWin32(realpathSync(root), root) ? root : null;
		} catch (error) {
			if (isEnoent(error)) return root;
			throw error;
		}
	} catch {
		return null;
	}
}

export function resolveDocumentWriteScope(session: ToolSession): DocumentWriteScope | undefined {
	const mode = getDocumentMode(session);
	return mode === undefined ? undefined : { mode, root: resolveDocumentWriteRoot(session.cwd) };
}

/** Where a write lands: its deepest existing ancestor realpathed plus the missing tail; `undefined`
 *  through a dangling symlink (the write would follow it somewhere unknowable) or on inspect failure. */
async function canonicalWritePath(absolutePath: string): Promise<string | undefined> {
	const tail: string[] = [];
	for (let current = absolutePath; ; current = path.dirname(current)) {
		try {
			return path.join(await fs.realpath(current), ...tail);
		} catch (error) {
			if (!isEnoent(error)) return undefined;
		}
		try {
			await fs.lstat(current);
			return undefined;
		} catch (error) {
			if (!isEnoent(error)) return undefined;
		}
		if (path.dirname(current) === current) return undefined;
		tail.unshift(path.basename(current));
	}
}

function isDocumentWriteTarget(target: string, root: string, mode: DocumentMode): boolean {
	const name = path.basename(target);
	const grandparent = path.dirname(path.dirname(target));
	if (mode === "requirements") return equalWin32(name, "requirements.md") && equalWin32(grandparent, root);
	return equalWin32(name, "sr-dependencies.json")
		? equalWin32(grandparent, root)
		: SR_DOCUMENTS.has(documentPathKey(name)) && equalWin32(path.dirname(grandparent), root);
}

/** Only collapse `..` after proving the directory it steps out of was reached without a link. */
async function canCollapseDocumentParents(root: string, parts: string[]): Promise<boolean> {
	const lastParent = parts.lastIndexOf("..");
	let current = root;
	try {
		for (let i = 0; i <= lastParent; i++) {
			const part = parts[i];
			if (part !== "..") {
				current = path.join(current, part);
				continue;
			}
			if (!equalWin32(await fs.realpath(current), current) || !(await fs.lstat(current)).isDirectory()) {
				return false;
			}
			current = path.dirname(current);
		}
		return true;
	} catch {
		return false;
	}
}

/** Return the checked target and its metadata before any writes in the call. */
export async function enforceDocumentWrite(
	session: ToolSession,
	{ root, mode }: DocumentWriteScope,
	targetPath: string,
): Promise<{ path: string; existing: Stats | undefined }> {
	if (root !== null) {
		const router = InternalUrlRouter.instance();
		const normalized = router.normalize(unwrapHashlineHeaderPath(targetPath));
		if (!router.canHandle(normalized)) {
			let resolved: string | undefined;
			try {
				resolved = resolveToCwd(normalized, session.cwd, true);
			} catch {
				// A target unavailable to the filesystem path resolver is not writable.
			}
			if (resolved !== undefined && path.isAbsolute(resolved)) {
				const win = process.platform === "win32";
				const parsedRoot = path.parse(resolved).root;
				const parts = resolved.slice(parsedRoot.length).split(win ? /[/\\]/u : "/");
				// Windows interprets trailing dots/spaces and NTFS stream suffixes specially.
				if (
					!(win && parts.some(part => part !== "." && part !== ".." && /:|[. ]$/u.test(part))) &&
					(!parts.includes("..") || (await canCollapseDocumentParents(parsedRoot, parts)))
				) {
					const authored = path.resolve(resolved);
					const target = await canonicalWritePath(authored);
					if (target && isDocumentWriteTarget(target, root, mode)) {
						if (
							mode === "requirements" &&
							!equalWin32(path.basename(path.dirname(authored)), path.basename(path.dirname(target)))
						) {
							throw new ToolError("Requirements mode: the path resolves to a different IR directory.");
						}
						if (mode === "solution") {
							const depth = equalWin32(path.basename(target), "sr-dependencies.json") ? 2 : 3;
							let requested = authored;
							let actual = target;
							for (let i = 0; i < depth; i++) {
								if (!equalWin32(path.basename(requested), path.basename(actual))) {
									throw new ToolError(documentWriteError(mode));
								}
								requested = path.dirname(requested);
								actual = path.dirname(actual);
							}
						}
						const existing = await fs.stat(target).catch(error => {
							if (!isEnoent(error)) throw error;
							return undefined;
						});
						if (existing?.isFile() && existing.nlink !== 1) {
							throw new ToolError("Document mode: cannot write a file shared through hard links.");
						}
						return { path: target, existing };
					}
				}
			}
		}
	}
	throw new ToolError(documentWriteError(mode));
}

/** True when `targetPath` resolves (via {@link resolvePlanPath}, like the eventual write) into the
 *  session-local artifact sandbox, which plan mode treats as freely writable scratch/plan space. */
export async function targetsLocalSandbox(
	session: ToolSession,
	targetPath: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const roots = InternalUrlRouter.instance().sandboxRoots(sessionResolveContext(session, { signal }));
	if (roots.length === 0) return false;
	const resolved = await resolvePlanPath(session, targetPath, signal).catch(() => undefined);
	if (resolved === undefined || !path.isAbsolute(resolved)) return false;
	// Compare canonical paths: symlinked ancestors, `/tmp` vs `/private/tmp` on macOS.
	const target = await canonicalWritePath(path.resolve(resolved));
	if (target === undefined) return false;
	for (const root of roots) {
		const realRoot = await canonicalWritePath(root);
		if (realRoot !== undefined && (target === realRoot || target.startsWith(`${realRoot}${path.sep}`))) return true;
	}
	return false;
}

/**
 * Resolve a write/edit target (hashline header `[path#TAG]` unwrapped) to its absolute path:
 * internal URLs locate through their scheme handler (entry need not exist; non-local URLs throw),
 * plain paths resolve against the session cwd. `signal` aborts a vault root lookup.
 */
export async function resolvePlanPath(session: ToolSession, targetPath: string, signal?: AbortSignal): Promise<string> {
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(unwrapHashlineHeaderPath(targetPath));
	if (router.canHandle(normalized)) {
		return router.requireLocal(normalized, "write", sessionResolveContext(session, { signal }), { create: true });
	}
	return resolveToCwd(normalized, session.cwd);
}

/** Execution guard shared by write targets: document modes stay in the project; plans stay in the sandbox. */
export async function enforcePlanModeWrite(
	session: ToolSession,
	targetPath: string,
	options?: { move?: string; op?: "create" | "update" | "delete"; signal?: AbortSignal },
): Promise<void> {
	const documentScope = resolveDocumentWriteScope(session);
	if (documentScope) {
		if (options?.move || options?.op === "delete") throw new ToolError(documentWriteError(documentScope.mode));
		await enforceDocumentWrite(session, documentScope, targetPath);
		return;
	}
	if (!session.getPlanModeState?.()?.enabled) return;
	if (options?.move) throw new ToolError("Plan mode: renaming files is not allowed.");
	if (options?.op === "delete") throw new ToolError("Plan mode: deleting files is not allowed.");
	if (await targetsLocalSandbox(session, targetPath, options?.signal)) return;

	throw new ToolError(PLAN_MODE_READ_ONLY_ERROR);
}
