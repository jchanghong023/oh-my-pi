import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimit } from "../../../../task/parallel";
import { parseGitBool } from "../../../../utils/git-config";
import { parseGitDiffSectionPaths, splitPatchSections } from "../../../../utils/git-diff-paths";
import { reviewExclusionReason } from "./diff";

export type WorkspaceReviewKind = "entire-repository" | "fork-net";

export interface WorkspaceReviewFile {
	path: string;
	oldPath?: string;
	status: "file" | "added" | "modified" | "deleted" | "renamed" | "untracked" | "restored";
}

async function isWorkspaceFile(root: string, file: string): Promise<boolean> {
	try {
		const stat = await fs.lstat(path.join(root, file));
		return stat.isFile() || stat.isSymbolicLink();
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return false;
		throw error;
	}
}

async function entireRepository(cwd: string) {
	const repo = vcs.require(cwd);
	const root = repo.root();
	const [tracked, others] = await Promise.all([repo.lsFiles(false, false), repo.lsFiles(true, true)]);
	const paths = new Set(tracked);
	for (const file of others) paths.add(file);
	const { results } = await mapWithConcurrencyLimit(
		[...paths],
		16,
		async (file): Promise<WorkspaceReviewFile | undefined> => {
			if (reviewExclusionReason(file) || !(await isWorkspaceFile(root, file))) return undefined;
			return { path: file, status: "file" };
		},
	);
	return { root, files: results.filter(file => file !== undefined) };
}

/** Read a working file as Git would store it, without adding it to the index. */
async function workspaceBlob(repo: VcsGitRepo, root: string, file: string, mode?: string): Promise<Buffer | undefined> {
	const absolute = path.join(root, file);
	const stat = await fs.lstat(absolute);
	if (stat.isSymbolicLink()) {
		if (mode && mode !== "120000") return undefined;
		return fs.readlink(absolute, { encoding: "buffer" });
	}
	if (!stat.isFile()) return undefined;
	if (mode === "120000") {
		if (parseGitBool(await repo.configGet("core.symlinks")) !== false) return undefined;
		return fs.readFile(absolute);
	}
	if (
		mode &&
		(mode === "100755") !== !!(stat.mode & 0o100) &&
		parseGitBool(await repo.configGet("core.filemode")) !== false
	)
		return undefined;
	const [data] = await repo.worktreeToGit([{ path: file, data: await fs.readFile(absolute) }]);
	return data;
}

async function forkNet(cwd: string) {
	const repo = vcs.requireGit(cwd);
	const { repoRoot: root, isReftable } = repo.info();
	const baseline = await repo.resolveRef("refs/heads/upstream");
	if (!baseline) throw new Error("Missing local upstream branch");

	// changedFiles drops rename sources. A zero input budget keeps both paths in
	// the native diff headers without rendering hunks. Reftable uses Git CLI,
	// which ignores that budget, so bound its captured output separately.
	const [diff, tree, tracked, others] = await Promise.all([
		repo.diffText({
			base: baseline,
			context: 0,
			maxInputBytes: 0,
			skipLargeFiles: true,
			maxBytes: isReftable ? 64 * 1024 * 1024 : undefined,
		}),
		repo.lsTree(baseline, []),
		repo.lsFiles(false, false),
		repo.lsFiles(true, true),
	]);
	const modes = new Map(tree.map(entry => [entry.path, entry.mode]));
	const index = new Set(tracked);
	const untracked = new Set(others);
	const files: WorkspaceReviewFile[] = [];
	// A content-only comparison can omit pure moves (identical blob and mode).
	// Reconcile the two path sets as well, without reading unchanged files.
	const missing = new Set(
		tree.filter(entry => !index.has(entry.path) && !untracked.has(entry.path)).map(entry => entry.path),
	);
	const extra = new Set(tracked.filter(file => !modes.has(file)));
	for (const section of splitPatchSections(diff)) {
		if (!section) continue;
		const { oldPath, newPath } = parseGitDiffSectionPaths(section);
		const file = newPath ?? oldPath;
		if (!file) throw new Error("Could not determine the path of a change against upstream");
		// The skipped header alone does not distinguish adds from deletes.
		// A rename whose source reappeared is an addition plus a possible restoration.
		const source = oldPath && modes.has(oldPath) && !untracked.has(oldPath) ? oldPath : undefined;
		if (source) missing.delete(source);
		extra.delete(file);
		if (!index.has(file) || !(await isWorkspaceFile(root, file))) {
			if (source) files.push({ path: source, status: "deleted" });
		} else if (source && source !== file) {
			files.push({ path: file, oldPath: source, status: "renamed" });
		} else {
			files.push({ path: file, status: source ? "modified" : "added" });
		}
	}
	const moves = new Map<string, string[]>();
	for (const file of missing) {
		if (!extra.size) break;
		const blob = await repo.readTreeBlob(baseline, file);
		if (blob.truncated) continue;
		const key = Bun.SHA256.hash(blob.data, "hex");
		const sources = moves.get(key);
		if (sources) sources.push(file);
		else moves.set(key, [file]);
	}
	for (const file of extra) {
		if (!(await isWorkspaceFile(root, file))) continue;
		const data = moves.size ? await workspaceBlob(repo, root, file) : undefined;
		const oldPath = data && moves.get(Bun.SHA256.hash(data, "hex"))?.pop();
		if (oldPath) {
			missing.delete(oldPath);
			files.push({ path: file, oldPath, status: "renamed" });
		} else {
			files.push({ path: file, status: "added" });
		}
	}
	for (const file of missing) files.push({ path: file, status: "deleted" });
	for (const file of untracked) {
		if (!(await isWorkspaceFile(root, file))) continue;
		const mode = modes.get(file);
		if (mode) {
			const data = await workspaceBlob(repo, root, file, mode);
			if (data) {
				const blob = await repo.readTreeBlob(baseline, file, data.length + 1);
				if (!blob.truncated && blob.data.equals(data)) continue;
			}
		}
		files.push({ path: file, status: mode ? "restored" : "untracked" });
	}
	if (!files.length) throw new Error("No net changes against upstream");
	return { root, baseline, files: files.filter(file => !reviewExclusionReason(file.path)) };
}

export async function readWorkspaceReview(
	cwd: string,
	kind: WorkspaceReviewKind,
): Promise<{ root: string; baseline?: string; files: WorkspaceReviewFile[] }> {
	const scope = kind === "entire-repository" ? await entireRepository(cwd) : await forkNet(cwd);
	if (!scope.files.length) throw new Error("No reviewable files");
	return scope;
}
