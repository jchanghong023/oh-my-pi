import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileType, glob, type VcsGitRepo, type VcsRepo } from "@oh-my-pi/pi-natives";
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

async function workspaceKind(root: string, file: string) {
	try {
		const stat = await fs.lstat(path.join(root, file));
		if (stat.isFile() || stat.isSymbolicLink()) return "file";
		if (stat.isDirectory()) return "directory";
	} catch (error) {
		if (!isEnoent(error) && !isEnotdir(error)) throw error;
	}
	return undefined;
}

export async function untrackedReviewFiles(repo: VcsRepo) {
	const paths = await repo.lsFiles(true, true);
	const root = repo.root();
	const { results } = await mapWithConcurrencyLimit(paths, 16, async file => {
		if (reviewExclusionReason(file)) return undefined;
		const absolute = path.join(root, file);
		const stat = await fs.lstat(absolute);
		if (stat.isSymbolicLink()) return { path: file, linesAdded: 1 };
		if (!stat.isFile()) return undefined;

		// Count additions without retaining a patch or loading large files into memory.
		let linesAdded = 0;
		let partial = false;
		for await (const chunk of Bun.file(absolute).stream()) {
			if (chunk.includes(0)) return { path: file, linesAdded: 0 };
			for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) linesAdded++;
			partial = chunk.at(-1) !== 10;
		}
		return { path: file, linesAdded: linesAdded + Number(partial) };
	});
	return results.filter(file => file !== undefined);
}

async function entireRepository(cwd: string) {
	const repo = vcs.require(cwd);
	const root = repo.root();
	const paths = new Set(await repo.lsFiles(false, false));
	if (repo.kind() === "jj") {
		// JJ lists the last snapshot of @. Walk the live workspace without taking a new snapshot.
		const { matches } = await glob({ path: root, pattern: "**/*", hidden: true, exclude: [".jj", ".git"] });
		for (const entry of matches) {
			if (entry.fileType !== FileType.Dir) paths.add(entry.path);
		}
	} else {
		// The native index listing omits unmerged stages. Porcelain also supplies non-ignored new files.
		const records = (await repo.statusPorcelain({ untracked: "all", nulTerminated: true })).split("\0");
		for (let i = 0; i < records.length; i++) {
			const record = records[i];
			const xy = record.slice(0, 2);
			if (xy === "??" || xy.includes("U") || xy === "AA" || xy === "DD") paths.add(record.slice(3));
			if (xy.includes("R") || xy.includes("C")) i++; // skip the separate source path
		}
	}
	const { results } = await mapWithConcurrencyLimit(
		[...paths],
		16,
		async (file): Promise<WorkspaceReviewFile | undefined> => {
			if (reviewExclusionReason(file) || (await workspaceKind(root, file)) !== "file") return undefined;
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
			// Without a top-level pathspec the native index diff can inherit the process cwd.
			files: [":/"],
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
	// Native worktree diffs skip submodule HEAD changes. A checked-out
	// module overrides the index; an uninitialized directory does not.
	const checkedOut = new Map<string, boolean>();
	for (const { path: file, mode } of tree) {
		if (mode !== "160000" || !index.has(file)) continue;
		const absolute = path.join(root, file);
		if (!(await fs.exists(path.join(absolute, ".git"))) || !(await fs.lstat(absolute)).isDirectory()) continue;
		const module = vcs.git(absolute);
		if (!module || (await fs.realpath(module.info().repoRoot)) !== (await fs.realpath(absolute))) continue;
		const [before, after] = await Promise.all([repo.resolveRef(`${baseline}:${file}`), module.headSha()]);
		if (before && after) checkedOut.set(file, before !== after);
	}
	// The zero input budget can strip even the mode from a gitlink header.
	const isGitlink = async (file: string, section = "") => {
		const mode = /^new(?: file)? mode 160000$/m;
		if (mode.test(section)) return true;
		return mode.test(await repo.diffText({ base: baseline, files: [`:(top,literal)${file}`], context: 0 }));
	};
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
		if (checkedOut.has(file) && source === file) continue;
		const kind = index.has(file) ? await workspaceKind(root, file) : undefined;
		const knownLink = source && modes.get(source) === "160000";
		if (!kind || (kind === "directory" && !knownLink && !(await isGitlink(file, section)))) {
			if (source) files.push({ path: source, status: "deleted" });
		} else if (source && source !== file) {
			files.push({ path: file, oldPath: source, status: "renamed" });
		} else {
			files.push({ path: file, status: source ? "modified" : "added" });
		}
	}
	for (const [file, changed] of checkedOut) {
		if (changed) files.push({ path: file, status: "modified" });
	}
	const moves = new Map<string, string[]>();
	for (const file of missing) {
		if (!extra.size) break;
		let key: string;
		if (modes.get(file) === "160000") {
			const id = await repo.resolveRef(`${baseline}:${file}`);
			if (!id) continue;
			key = `gitlink:${id}`;
		} else {
			const blob = await repo.readTreeBlob(baseline, file);
			if (blob.truncated) continue;
			key = Bun.SHA256.hash(blob.data, "hex");
		}
		const sources = moves.get(key);
		if (sources) sources.push(file);
		else moves.set(key, [file]);
	}
	for (const file of extra) {
		const kind = await workspaceKind(root, file);
		if (!kind || (kind === "directory" && !(await isGitlink(file)))) continue;
		let oldPath: string | undefined;
		if (moves.size && kind === "directory") {
			const id = await repo.resolveRef(`:${file}`);
			if (id) oldPath = moves.get(`gitlink:${id}`)?.pop();
		} else if (moves.size) {
			const data = await workspaceBlob(repo, root, file);
			if (data) oldPath = moves.get(Bun.SHA256.hash(data, "hex"))?.pop();
		}
		if (oldPath) {
			missing.delete(oldPath);
			files.push({ path: file, oldPath, status: "renamed" });
		} else {
			files.push({ path: file, status: "added" });
		}
	}
	for (const file of missing) files.push({ path: file, status: "deleted" });
	for (const file of untracked) {
		if ((await workspaceKind(root, file)) !== "file") continue;
		const mode = modes.get(file);
		if (mode && mode !== "160000") {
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
