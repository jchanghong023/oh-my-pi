import type { Dirent } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
	DeleteResult,
	EditResult,
	FileInfo,
	LsResult,
	ReadRawResult,
	WriteResult,
} from "../../../../vendor/openwiki/src/compat/backend.js";
import { OPEN_WIKI_DIR } from "../../../../vendor/openwiki/src/config/constants.js";
import { isFileNotFoundError } from "../../../../vendor/openwiki/src/platform/fs-errors.js";
import { OpenWikiIgnore } from "../../../../vendor/openwiki/src/agent/openwiki-ignore.js";

/** Options for the confined local backend. */
export interface OpenWikiBackendOptions {
	rootDir: string;
	openWikiIgnore?: OpenWikiIgnore;
}

interface ResolvedPath {
	host: string;
	rel: string;
	virtual: string;
}

/**
 * Filesystem backend for code-owned OpenWiki lifecycle work.
 *
 * Replaces upstream's deepagents `LocalShellBackend` with direct confined fs
 * operations: no shell, no model tool framework, no external runtime. All paths
 * are virtual POSIX paths rooted at the repository; writes stay under
 * `openwiki/`, `.openwikiignore` exclusions are enforced, and Claims sidecars
 * remain implementation-owned.
 */
export class OpenWikiLocalShellBackend {
	readonly #rootDir: string;
	readonly #ignore: OpenWikiIgnore;
	#realRoot: Promise<string> | undefined;

	constructor(options: OpenWikiBackendOptions) {
		this.#rootDir = path.resolve(options.rootDir);
		this.#ignore = options.openWikiIgnore ?? new OpenWikiIgnore([]);
	}

	async read(filePath: string, offset?: number, limit?: number): Promise<ReadRawResult> {
		const denial = this.#denyRead(filePath);
		if (denial) return { error: denial };

		const resolved = await this.#resolve(filePath);
		if (typeof resolved === "string") return { error: resolved };
		// An in-tree alias may point at a file that the virtual path alone would not exclude.
		const canonical = await this.#canonicalReadTarget(resolved, filePath);
		if (typeof canonical !== "string") return canonical;

		try {
			const content = await readFile(resolved.host, "utf8");
			if (offset === undefined && limit === undefined) {
				return { data: { content } };
			}
			const lines = content.split("\n");
			const start = Math.max(0, (offset ?? 1) - 1);
			return { data: { content: lines.slice(start, start + (limit ?? lines.length)).join("\n") } };
		} catch (error) {
			if (isFileNotFoundError(error)) return { error: "file_not_found" };
			throw error;
		}
	}

	async readRaw(filePath: string): Promise<ReadRawResult> {
		return this.read(filePath);
	}

	async write(filePath: string, content: string): Promise<WriteResult> {
		const denial = this.#denyWrite(filePath);
		if (denial) return { error: denial };

		const resolved = await this.#resolve(filePath);
		if (typeof resolved === "string") return { error: resolved };
		const symlink = await this.#symlinkError(resolved.host);
		if (symlink) return { error: symlink };

		await mkdir(path.dirname(resolved.host), { recursive: true });
		await writeFile(resolved.host, content, "utf8");
		return { path: resolved.virtual };
	}

	async edit(filePath: string, oldString: string, newString: string, replaceAll = false): Promise<EditResult> {
		const denial = this.#denyWrite(filePath);
		if (denial) return { error: denial };

		const resolved = await this.#resolve(filePath);
		if (typeof resolved === "string") return { error: resolved };
		const symlink = await this.#symlinkError(resolved.host);
		if (symlink) return { error: symlink };

		let content: string;
		try {
			content = await readFile(resolved.host, "utf8");
		} catch (error) {
			if (isFileNotFoundError(error)) return { error: "file_not_found" };
			throw error;
		}
		if (!content.includes(oldString)) {
			return { error: `Edit target is absent in ${resolved.virtual}.` };
		}
		const updated = replaceAll
			? content.replaceAll(oldString, () => newString)
			: content.replace(oldString, () => newString);
		await writeFile(resolved.host, updated, "utf8");
		return { path: resolved.virtual };
	}

	async delete(filePath: string): Promise<DeleteResult> {
		const denial = this.#denyWrite(filePath);
		if (denial) return { error: denial };

		const resolved = await this.#resolve(filePath);
		if (typeof resolved === "string") return { error: resolved };
		const symlink = await this.#symlinkError(resolved.host);
		if (symlink) return { error: symlink };

		try {
			await rm(resolved.host);
		} catch (error) {
			if (isFileNotFoundError(error)) return { error: "file_not_found" };
			throw error;
		}
		return { path: resolved.virtual };
	}

	async ls(dirPath: string): Promise<LsResult> {
		const denial = this.#denyRead(dirPath, true);
		if (denial) return { error: denial };

		const resolved = await this.#resolve(dirPath);
		if (typeof resolved === "string") return { error: resolved };
		const canonicalDir = await this.#canonicalReadTarget(resolved, dirPath, true);
		if (typeof canonicalDir !== "string") return canonicalDir;

		let entries: Dirent[];
		try {
			entries = await readdir(resolved.host, { withFileTypes: true });
		} catch (error) {
			if (isFileNotFoundError(error)) return { error: "file_not_found" };
			throw error;
		}

		const files: FileInfo[] = [];
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			// Filter by where the entry really lives, not only by the caller's alias.
			const canonicalEntry = path.posix.join(canonicalDir, entry.name);
			if (this.#ignore.ignores(canonicalEntry.slice(1), entry.isDirectory()) || isClaimsStatePath(canonicalEntry)) {
				continue;
			}
			files.push({ path: path.posix.join(resolved.virtual, entry.name), is_dir: entry.isDirectory() });
		}
		return { path: resolved.virtual, files };
	}

	#denyRead(filePath: string, isDirectory = false): string | undefined {
		return this.#denyReadVirtual(normalizeVirtualPath(filePath), filePath, isDirectory);
	}

	#denyReadVirtual(virtual: string, filePath: string, isDirectory = false): string | undefined {
		if (this.#ignore.ignores(virtual.slice(1), isDirectory)) {
			return `Path is excluded by .openwikiignore: ${filePath}`;
		}
		if (isClaimsStatePath(virtual)) {
			return `OpenWiki Claims state is implementation-owned: ${filePath}`;
		}
		return undefined;
	}

	/** Reapply the read gates to the canonical in-tree target behind any alias. */
	async #canonicalReadTarget(
		resolved: ResolvedPath,
		filePath: string,
		isDirectory = false,
	): Promise<string | { error: string }> {
		const root = await this.#root();
		let real: string;
		try {
			real = await realpath(resolved.host);
		} catch (error) {
			if (isFileNotFoundError(error)) return { error: "file_not_found" };
			throw error;
		}
		if (!isInside(root, real)) {
			return { error: `Path escapes the OpenWiki workspace: ${filePath}` };
		}
		const virtual = `/${path.relative(root, real).split(path.sep).join("/")}`;
		const denial = this.#denyReadVirtual(virtual, filePath, isDirectory);
		return denial ? { error: denial } : virtual;
	}

	#denyWrite(filePath: string): string | undefined {
		const denial = this.#denyRead(filePath);
		if (denial) return denial;

		const virtual = normalizeVirtualPath(filePath);
		if (!isOpenWikiDocsPath(virtual)) {
			return `OpenWiki repository runs may only write under /${OPEN_WIKI_DIR}/. Refused path: ${filePath}`;
		}
		return undefined;
	}

	async #resolve(filePath: string): Promise<ResolvedPath | string> {
		const virtual = normalizeVirtualPath(filePath);
		const rel = virtual.slice(1);
		const host = path.resolve(this.#rootDir, rel);
		const root = await this.#root();
		if (!isInside(root, host)) return `Path escapes the OpenWiki workspace: ${filePath}`;
		const symlinkCheck = await this.#noEscapingSymlink(root, host);
		if (symlinkCheck === "missing") return "file_not_found";
		if (!symlinkCheck) return `Path escapes the OpenWiki workspace: ${filePath}`;
		return { host, rel, virtual };
	}

	#root(): Promise<string> {
		this.#realRoot ??= realpath(this.#rootDir);
		return this.#realRoot;
	}

	/** Rejects any symlink in the target or its ancestors before a mutation. */
	async #symlinkError(host: string): Promise<string | undefined> {
		const root = await this.#root();
		const relative = path.relative(root, host);
		let current = root;
		for (const segment of relative.split(path.sep).filter(Boolean)) {
			current = path.join(current, segment);
			let info;
			try {
				info = await lstat(current);
			} catch {
				return undefined;
			}
			if (info.isSymbolicLink()) {
				return `OpenWiki refuses to mutate a symlink or its target: ${current}`;
			}
		}
		return undefined;
	}

	/** Returns "missing" for a dangling symlink and false when a symlink leaves the root. */
	async #noEscapingSymlink(root: string, host: string): Promise<boolean | "missing"> {
		const relative = path.relative(root, host);
		let current = root;
		for (const segment of relative.split(path.sep).filter(Boolean)) {
			current = path.join(current, segment);
			let info;
			try {
				info = await lstat(current);
			} catch {
				// A missing child can be created safely; later segments cannot exist.
				break;
			}
			if (info.isSymbolicLink()) {
				let real: string;
				try {
					real = await realpath(current);
				} catch (error) {
					if (isFileNotFoundError(error)) return "missing";
					throw error;
				}
				if (!isInside(root, real)) return false;
				current = real;
			}
		}
		return true;
	}
}

/** Whether a candidate path is the root itself or one of its descendants. */
function isInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Whether a virtual path resolves inside OpenWiki-owned Claims state. */
export function isClaimsStatePath(filePath: string): boolean {
	const normalized = normalizeVirtualPath(filePath).toLowerCase();
	return normalized === `/${OPEN_WIKI_DIR}/.claims` || normalized.startsWith(`/${OPEN_WIKI_DIR}/.claims/`);
}

/** Whether a virtual path resolves inside the `openwiki/` docs tree. */
export function isOpenWikiDocsPath(filePath: string): boolean {
	const normalized = normalizeVirtualPath(filePath).slice(1);
	return normalized === OPEN_WIKI_DIR || normalized.startsWith(`${OPEN_WIKI_DIR}/`);
}

/** Converts a model-facing path into one canonical absolute virtual path. */
function normalizeVirtualPath(filePath: string): string {
	const slashed = filePath.trim().replace(/\\/gu, "/");
	return path.posix.normalize(`/${slashed.replace(/^\/+/u, "")}`);
}
