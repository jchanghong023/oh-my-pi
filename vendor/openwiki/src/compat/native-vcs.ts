/**
 * OpenWiki's repository reads, served by OMP's in-process Git binding.
 *
 * This is the only repository access layer for the embedded skill: no Git
 * subprocess is spawned here. The shapes and best-effort rules mirror
 * `src/agent/utils.ts` at the pinned upstream baseline so the lifecycle can
 * use the same fingerprint, drift, and planner-context decisions.
 */
import path from "node:path";
import { readFileSync, statSync } from "node:fs";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

type GitRepo = NonNullable<ReturnType<typeof vcs.git>>;
type CommitDetails = Awaited<ReturnType<GitRepo["commitDetails"]>>;

type PathListing = {
	tracked: string[];
	untracked: string[];
	status: Array<{ code: string; path: string }>;
};

export interface OpenWikiNativeVcs {
	repositoryRoot(candidate: string): Promise<string>;
	head(root: string): Promise<string>;
	headSha(root: string): Promise<string | undefined>;
	readableCommit(root: string, sha: string): Promise<boolean>;
	listPaths(root: string): Promise<{
		tracked: string[];
		untracked: string[];
		status: Array<{ code: string; path: string }>;
	}>;
	changedPaths(root: string, baseGitHead?: string): Promise<string[]>;
	committedPaths(root: string, baseGitHead: string): Promise<string[]>;
	commitContext(
		root: string,
		baseGitHead: string,
	): Promise<Array<{ sha: string; subject: string; body: string }>>;
}

/** A checkout whose repository format OMP cannot read without external Git. */
export class OpenWikiVcsUnsupportedError extends Error {
	readonly code = "UnsupportedRepositoryFormat";

	constructor(message: string) {
		super(message);
		this.name = "OpenWikiVcsUnsupportedError";
	}
}

const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const OPEN_WIKI_DIR = "openwiki";

const COMMIT_CONTEXT_MAX_COMMITS = 20;
const COMMIT_CONTEXT_MAX_SUBJECT_CHARS = 200;
const COMMIT_CONTEXT_MAX_BODY_CHARS = 400;
const COMMIT_CONTEXT_MAX_TOTAL_CHARS = 6000;

function openGit(root: string): GitRepo {
	const repo = vcs.git(root);
	if (!repo) {
		if (vcs.isPureJj(root)) {
			throw new OpenWikiVcsUnsupportedError(
				`OpenWiki requires a Git worktree; the path is in a Jujutsu-only workspace: ${root}`,
			);
		}
		const asGitDir = vcs.git(root, { gitDirs: true });
		if (asGitDir || isBareGitDirectory(root)) {
			throw new OpenWikiVcsUnsupportedError(
				`OpenWiki requires a Git worktree; a bare Git repository or .git directory has no work tree: ${root}`,
			);
		}
		throw new Error(`Not inside a Git worktree: ${root}`);
	}
	const info = repo.info();
	if (info.repoRoot === info.gitDir) {
		throw new OpenWikiVcsUnsupportedError(
			`OpenWiki requires a Git worktree; this Git directory has no work tree: ${root}`,
		);
	}
	// gitoxide cannot read reftable refs; the native binding would fall back to
	// an external `git`, which the embedded skill must not require.
	if (info.isReftable) {
		throw new OpenWikiVcsUnsupportedError(
			`OpenWiki cannot read this repository without external Git: reftable refs are unsupported at ${root}`,
		);
	}
	return repo;
}

/**
 * Mirrors the native `is_git_directory` probe for paths the Git discovery
 * bridge does not report as git directories: a HEAD file plus objects and
 * refs in the common dir means there is no checkout root to return.
 */
function isBareGitDirectory(candidate: string): boolean {
	try {
		if (!statSync(path.join(candidate, "HEAD")).isFile()) return false;
		let commonDir = candidate;
		try {
			if (statSync(path.join(candidate, "commondir")).isFile()) {
				const target = readFileSync(path.join(candidate, "commondir"), "utf8").trim();
				if (target) commonDir = path.resolve(candidate, target);
			}
		} catch {
			// No commondir: a bare repository is its own common directory.
		}
		return (
			statSync(path.join(commonDir, "objects")).isDirectory() &&
			statSync(path.join(commonDir, "refs")).isDirectory()
		);
	} catch {
		return false;
	}
}

/** Validates and normalizes one repository-relative Git path. */
function assertGitPath(value: string): string {
	if (!value || path.posix.isAbsolute(value)) {
		throw new Error(`Git returned an invalid repository path: ${value}`);
	}
	const normalized = path.posix.normalize(value);
	if (normalized === ".." || normalized.startsWith("../")) {
		throw new Error(`Git returned an escaping repository path: ${value}`);
	}
	return normalized;
}

/** Decodes a complete NUL-terminated Git record stream without filename loss. */
function splitNul(output: string): string[] {
	if (output.length === 0) return [];
	if (!output.endsWith("\u0000")) {
		throw new Error("Git returned non-NUL-terminated fingerprint output.");
	}
	return output.slice(0, -1).split("\u0000");
}

/**
 * Parses porcelain records. The native binding cannot pass `--no-renames`, so
 * rename/copy records are expanded into the same one-path-per-record entries
 * that upstream's no-rename status produces.
 */
function parseStatus(output: string): Array<{ code: string; path: string }> {
	const records = splitNul(output);
	const entries: Array<{ code: string; path: string }> = [];
	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];
		if (record.length < 4 || record[2] !== " ") {
			throw new Error("Git returned malformed porcelain status output.");
		}
		const code = record.slice(0, 2);
		const entryPath = assertGitPath(record.slice(3));
		const [x, y] = code;
		if (x === "R" || x === "C") {
			const source = records[index + 1];
			if (source === undefined) {
				throw new Error("Git returned malformed porcelain status output.");
			}
			const sourcePath = assertGitPath(source);
			index += 1;
			if (x === "R") entries.push({ code: "D ", path: sourcePath });
			// A copy never removes the source. Keep the worktree column so the
			// destination matches `git status --no-renames` exactly.
			entries.push({
				code: `A${y === " " ? " " : y}`,
				path: entryPath,
			});
			continue;
		}
		if (y === "R" || y === "C") {
			const source = records[index + 1];
			if (source === undefined) {
				throw new Error("Git returned malformed porcelain status output.");
			}
			const sourcePath = assertGitPath(source);
			index += 1;
			if (y === "R") entries.push({ code: " D", path: sourcePath });
			entries.push({ code: "??", path: entryPath });
			continue;
		}
		entries.push({ code, path: entryPath });
	}
	return entries;
}

function isOpenWikiPath(candidate: string): boolean {
	return (
		candidate === OPEN_WIKI_DIR || candidate.startsWith(`${OPEN_WIKI_DIR}/`)
	);
}

function normalizeGitPath(value: string): string {
	return value.trim().replace(/\\/gu, "/");
}

/** Orders strings by UTF-16 code unit, as upstream fingerprint sorting does. */
function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

async function bestEffort<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await operation();
	} catch {
		return fallback;
	}
}

/** Shared read-only listing of index, untracked and porcelain status paths. */
async function readPaths(repo: GitRepo): Promise<PathListing> {
	const [tracked, untracked, statusOutput] = await Promise.all([
		repo.lsFiles(false, true),
		repo.lsFiles(true, true),
		repo.statusPorcelain({ untracked: "all", nulTerminated: true }),
	]);
	const status = parseStatus(statusOutput);
	const trackedSet = new Set(tracked.map(assertGitPath));
	// lsFiles(false, ...) drops unmerged index stages. Porcelain status
	// still names those paths; union them back and dedup like ls-files.
	for (const entry of status) {
		if (entry.code.includes("U") || entry.code === "AA" || entry.code === "DD") {
			trackedSet.add(entry.path);
		}
	}
	return {
		tracked: [...trackedSet].sort(compareStrings),
		untracked: untracked.map(assertGitPath),
		status,
	};
}

/** Read-only tree-to-tree committed paths; missing history is best-effort empty. */
async function committedPathsOf(repo: GitRepo, baseGitHead: string): Promise<string[]> {
	return (
		await bestEffort(
			() => repo.changedFiles({ base: baseGitHead, head: "HEAD" }),
			[],
		)
	)
		.map(normalizeGitPath)
		.filter(Boolean);
}

/** Removes control characters from commit text, keeping tab and newline. */
function stripControlCharacters(value: string): string {
	return value
		.replace(/\r/gu, "")
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
}

/** Truncates text without splitting a surrogate pair. */
function truncateCodePoints(value: string, limit: number): string {
	const points = Array.from(value);
	return points.length <= limit ? value : `${points.slice(0, limit).join("")}…`;
}

/** `%s`/`%b` equivalent of a native commit's raw message, without a signature. */
function splitCommitMessage(message: string): { subject: string; body: string } {
	const lines = message.split("\n");
	const signature = lines.findIndex((line) =>
		/^-----BEGIN (?:PGP|SSH) SIGNATURE-----$/u.test(line),
	);
	const textLines = signature === -1 ? lines : lines.slice(0, signature);
	return {
		subject: textLines[0] ?? "",
		body: textLines.slice(1).join("\n"),
	};
}

export function createNativeVcs(): OpenWikiNativeVcs {
	return {
		async repositoryRoot(candidate: string): Promise<string> {
			return openGit(candidate).info().repoRoot;
		},

		async head(root: string): Promise<string> {
			const state = await openGit(root).head();
			if (state.commit && GIT_OBJECT_ID_PATTERN.test(state.commit)) {
				return state.commit;
			}
			if (state.kind === "ref" && state.refName) {
				return `unborn:${state.refName}`;
			}
			throw new Error("Unable to resolve repository HEAD for fingerprinting.");
		},

		async headSha(root: string): Promise<string | undefined> {
			const sha = await bestEffort(() => openGit(root).headSha(), null);
			return sha !== null && sha !== undefined && GIT_OBJECT_ID_PATTERN.test(sha)
				? sha
				: undefined;
		},

		async readableCommit(root: string, sha: string): Promise<boolean> {
			if (!GIT_OBJECT_ID_PATTERN.test(sha)) return false;
			return bestEffort(async () => {
				await openGit(root).commitDetails(sha);
				return true;
			}, false);
		},

		async listPaths(root: string): Promise<{
			tracked: string[];
			untracked: string[];
			status: Array<{ code: string; path: string }>;
		}> {
			return readPaths(openGit(root));
		},

		async changedPaths(root: string, baseGitHead?: string): Promise<string[]> {
			const repo = openGit(root);
			const paths = new Set<string>();
			if (baseGitHead) {
				for (const candidate of await committedPathsOf(repo, baseGitHead)) {
					paths.add(candidate);
				}
			}
			// Porcelain status is a read-only name source. A worktree blob diff
			// writes unstaged content into .git/objects and drops conflicts and
			// same-content renames.
			for (const candidate of await bestEffort(async () => {
				const listed = await readPaths(repo);
				return [
					...listed.status
						.filter((entry) => entry.code !== "??")
						.map((entry) => entry.path),
					...listed.untracked,
				];
			}, [] as string[])) {
				paths.add(normalizeGitPath(candidate));
			}
			return [...paths]
				.filter(Boolean)
				.filter((candidate) => !isOpenWikiPath(candidate))
				.sort(compareStrings);
		},

		async committedPaths(root: string, baseGitHead: string): Promise<string[]> {
			return committedPathsOf(openGit(root), baseGitHead);
		},

		async commitContext(
			root: string,
			baseGitHead: string,
		): Promise<Array<{ sha: string; subject: string; body: string }>> {
			if (!baseGitHead) return [];
			const repo = openGit(root);
			const shas = await bestEffort(
				async () => (await repo.revListRange(baseGitHead, "HEAD")).reverse(),
				[] as string[],
			);
			const commits: Array<{ sha: string; subject: string; body: string }> = [];
			let remaining = COMMIT_CONTEXT_MAX_TOTAL_CHARS;
			for (const sha of shas) {
				if (commits.length >= COMMIT_CONTEXT_MAX_COMMITS || remaining <= 0) break;
				let details: CommitDetails;
				let paths: string[];
				try {
					details = await repo.commitDetails(sha);
					// `git log` excludes merges; generated Wiki commits are not source intent.
					if (details.parents.length > 1) continue;
					paths = details.parents[0]
						? await repo.changedFiles({
								base: details.parents[0],
								head: sha,
							})
						: (await repo.lsTree(sha, [])).map((entry) => entry.path);
				} catch {
					continue;
				}
				if (
					!GIT_OBJECT_ID_PATTERN.test(details.sha) ||
					paths.length === 0 ||
					paths.every(isOpenWikiPath)
				) {
					continue;
				}
				const { subject: rawSubject, body: rawBody } = splitCommitMessage(
					details.message,
				);
				const subject = truncateCodePoints(
					stripControlCharacters(rawSubject).trim(),
					Math.min(COMMIT_CONTEXT_MAX_SUBJECT_CHARS, remaining),
				);
				remaining -= subject.length;
				const body = truncateCodePoints(
					stripControlCharacters(rawBody)
						.replace(/\n{3,}/gu, "\n\n")
						.trim(),
					Math.min(COMMIT_CONTEXT_MAX_BODY_CHARS, Math.max(remaining, 0)),
				);
				remaining -= body.length;
				commits.push({ sha: details.sha, subject, body });
			}
			return commits;
		},
	};
}
