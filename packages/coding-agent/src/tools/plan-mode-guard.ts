import { lstatSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import type { ToolSession } from ".";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";
import { resolveToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";

export const REQUIREMENTS_WRITE_ERROR =
	"Requirements mode: only creating or updating files under the project's requirements/ directory is allowed.";

export function isRequirementsMode(session: Pick<ToolSession, "getVibeModeState">): boolean {
	const state = session.getVibeModeState?.();
	return state?.enabled === true && state.workModeId === "requirements";
}

/** `undefined` outside requirements mode; `null` when its write root cannot safely be used. */
export function resolveRequirementsWriteRoot(session: ToolSession): string | null | undefined {
	if (!isRequirementsMode(session)) return undefined;
	try {
		const cwd = realpathSync(session.cwd);
		const gitRoot = vcs.gitInfo(cwd)?.repoRoot;
		const root = path.join(gitRoot && gitRoot !== cwd ? realpathSync(gitRoot) : cwd, "requirements");
		try {
			// Never adopt a symlink or junction as the writable root itself.
			return lstatSync(root).isDirectory() && realpathSync(root) === root ? root : null;
		} catch (error) {
			if (isEnoent(error)) return root;
			throw error;
		}
	} catch {
		return null;
	}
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

/** Return the canonical target, or refuse it before any writes in the call. */
export async function enforceRequirementsWrite(
	session: ToolSession,
	root: string | null,
	targetPath: string,
): Promise<string> {
	if (root !== null) {
		const router = InternalUrlRouter.instance();
		const normalized = router.normalize(unwrapHashlineHeaderPath(targetPath));
		if (!router.canHandle(normalized)) {
			let resolved: string | undefined;
			try {
				resolved = resolveToCwd(normalized, session.cwd);
			} catch {
				// A target unavailable to the filesystem path resolver is not writable.
			}
			if (resolved !== undefined && path.isAbsolute(resolved)) {
				const win = process.platform === "win32";
				const parts = resolved.slice(path.parse(resolved).root.length).split(win ? /[/\\]/u : "/");
				// Do not check a lexically collapsed path if the writer could traverse a link before `..`.
				// Windows also interprets trailing dots/spaces and NTFS stream suffixes specially.
				if (!parts.some(part => part === ".." || (win && part !== "." && /:|[. ]$/u.test(part)))) {
					const target = await canonicalWritePath(path.resolve(resolved));
					if (target?.startsWith(`${root}${path.sep}`)) return target;
				}
			}
		}
	}
	throw new ToolError(REQUIREMENTS_WRITE_ERROR);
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

/** Execution guard shared by write targets: requirements stay in the project, plans in the artifact sandbox. */
export async function enforcePlanModeWrite(
	session: ToolSession,
	targetPath: string,
	options?: { move?: string; op?: "create" | "update" | "delete"; signal?: AbortSignal },
): Promise<void> {
	const requirementsRoot = resolveRequirementsWriteRoot(session);
	if (requirementsRoot !== undefined) {
		if (options?.move || options?.op === "delete") throw new ToolError(REQUIREMENTS_WRITE_ERROR);
		await enforceRequirementsWrite(session, requirementsRoot, targetPath);
		return;
	}
	if (!session.getPlanModeState?.()?.enabled) return;
	if (options?.move) throw new ToolError("Plan mode: renaming files is not allowed.");
	if (options?.op === "delete") throw new ToolError("Plan mode: deleting files is not allowed.");
	if (await targetsLocalSandbox(session, targetPath, options?.signal)) return;

	throw new ToolError(
		"Plan mode: the working tree is read-only. Write your plan to a local://<slug>-plan.md file instead.",
	);
}
