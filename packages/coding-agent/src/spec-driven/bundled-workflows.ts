/**
 * Bundled OpenSpec skills and schemas.
 *
 * A checkout resolves `vendor/openspec` directly. Compiled binaries and npm
 * bundles carry one gzip-compressed Bun archive; the first lookup materializes
 * its contents under the agent cache and later lookups reuse that root. A source
 * install without `vendor/` falls back to the archive emitted beside `dist/`.
 * Publication renames a fully verified temporary tree into place so concurrent
 * processes never observe a partial extraction.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveCacheRoot, resolveRuntimeCachePath } from "@oh-my-pi/pi-natives/offline-root";
import type * as CacheFallback from "@oh-my-pi/pi-utils/cache-fallback";
import {
	getActiveProfile,
	getAgentCacheSubdir,
	getAgentDir,
	intranetFallbackPath,
	isCompanyOffline,
} from "@oh-my-pi/pi-utils/dirs";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import type * as FileLock from "@oh-my-pi/pi-utils/file-lock";
import { embeddedBundledWorkflowArchive } from "./bundled-workflows-archive";

export const BUNDLED_OPENSPEC_DIR = "openspec";
export const BUNDLED_OPENSPEC_MARKERS = [
	"LICENSE",
	"schemas/spec-driven/schema.yaml",
	"skills/openspec-new-change/SKILL.md",
] as const;

const SOURCE_PACKAGE_ROOT = path.resolve(import.meta.dir, "../../../..");
const SOURCE_PACKAGE_DIR = path.resolve(import.meta.dir, "../..");
const SOURCE_ARCHIVE_PATTERN = /^bundled-workflows\.tar.*\.gz$/;
const CACHE_DIRECTORY = "bundled-workflows";
const COMPLETE_MARKER = ".omp-complete";
/** Full member manifest (`<relative>\t<size>` per line) written beside the complete marker. */
const MANIFEST_FILE = ".omp-manifest";
const DIGEST_DOMAIN = "omp-bundled-workflows-v1";
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const WINDOWS_INVALID_SEGMENT = /[<>:"|?*\u0001-\u001f]/;
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i;

/**
 * Digest the compressed archive bytes: the build embeds it, the runtime
 * verifies it, and the source-side `dist` asset derives its cache key from it.
 */
export function bundledWorkflowArchiveDigest(bytes: Uint8Array): string {
	return crypto.createHash("sha256").update(DIGEST_DOMAIN).update("\0").update(bytes).digest("hex");
}

/** Resolve the absolute OpenSpec resource directory in the checkout or agent cache. */
export async function getBundledOpenSpecRoot(agentDir?: string): Promise<string> {
	if (!isCompiledBinary() && !process.env.PI_BUNDLED) return resolveSourceRoot(agentDir);

	const archive = embeddedBundledWorkflowArchive;
	if (!archive) throw new Error("Bundled workflow resources are missing from this build; rebuild omp.");
	if (!DIGEST_PATTERN.test(archive.digest)) throw new Error("Bundled workflow archive has an invalid content digest");
	return resolveArchiveRoot(archive.path, archive.digest, agentDir);
}

async function resolveSourceRoot(agentDir: string | undefined): Promise<string> {
	const root = path.join(SOURCE_PACKAGE_ROOT, "vendor", BUNDLED_OPENSPEC_DIR);
	const missing = await firstMissingMarker(root);
	if (!missing) return fs.realpath(root);

	// npm ships `src` but not `vendor/`; the release build emits the same single
	// archive beside `dist/cli.js`, so source SDK imports use the identical path.
	const archive = await findSourceArchive();
	if (!archive) {
		throw new Error(
			`Bundled OpenSpec resources are unavailable: ${root} is incomplete (${missing}) and no ` +
				`${SOURCE_ARCHIVE_PATTERN.source} asset exists in ${path.join(SOURCE_PACKAGE_DIR, "dist")}.`,
		);
	}
	return resolveArchiveRoot(archive.path, archive.digest, agentDir);
}

const sourceArchives = new Map<string, Promise<{ path: string; digest: string } | undefined>>();

function findSourceArchive(): Promise<{ path: string; digest: string } | undefined> {
	let found = sourceArchives.get(SOURCE_PACKAGE_DIR);
	if (!found) {
		found = readSourceArchive().catch(error => {
			sourceArchives.delete(SOURCE_PACKAGE_DIR);
			throw error;
		});
		sourceArchives.set(SOURCE_PACKAGE_DIR, found);
	}
	return found;
}

async function readSourceArchive(): Promise<{ path: string; digest: string } | undefined> {
	const directory = path.join(SOURCE_PACKAGE_DIR, "dist");
	let entries: string[];
	try {
		entries = await fs.readdir(directory);
	} catch {
		return undefined;
	}
	const candidates = entries.filter(entry => SOURCE_ARCHIVE_PATTERN.test(entry)).sort();
	if (candidates.length === 0) return undefined;
	if (candidates.length > 1) {
		throw new Error(`Multiple bundled workflow archives in ${directory} (${candidates.join(", ")}); keep one.`);
	}
	const archivePath = path.join(directory, candidates[0]!);
	const digest = bundledWorkflowArchiveDigest(await Bun.file(archivePath).bytes());
	return { path: archivePath, digest };
}

const extractions = new Map<string, Promise<string>>();

function resolveArchiveRoot(archivePath: string, digest: string, agentDir: string | undefined): Promise<string> {
	const defaultDir = getAgentDir();
	const requestedDir = path.resolve(agentDir ?? defaultDir);
	// Tool and discovery callers pass the resolved default directory explicitly;
	// a different SDK directory keeps its historical local cache.
	if (process.platform === "linux" && isCompanyOffline() && requestedDir === path.resolve(defaultDir)) {
		// Like the file lock, defer the runtime helper so archive builds can import the digest on its own.
		const { withCacheFallback }: typeof CacheFallback = require("@oh-my-pi/pi-utils/cache-fallback.js");
		return withCacheFallback(getAgentCacheSubdir(CACHE_DIRECTORY), async dir => {
			if (!intranetFallbackPath(dir)) return resolveCachedArchive(archivePath, digest, dir);
			const sharedRoot = resolveCacheRoot(getActiveProfile());
			if (!sharedRoot) throw unsafeCacheDirectory();
			// Start with a private namespace, not a previously published tree in a shared cache directory.
			return resolveCachedArchive(archivePath, digest, path.join(dir, "private"), sharedRoot);
		});
	}
	return resolveCachedArchive(archivePath, digest, path.join(requestedDir, "cache", CACHE_DIRECTORY));
}

function unsafeCacheDirectory(): Error {
	return Object.assign(new Error("Unsafe OpenSpec shared cache directory"), { code: "EACCES" });
}

function resolveCachedArchive(
	archivePath: string,
	digest: string,
	cacheRoot: string,
	sharedRoot?: string,
): Promise<string> {
	const extractionKey = `${cacheRoot}\0${digest}`;
	let extraction = extractions.get(extractionKey);
	if (!extraction) {
		extraction = extractArchive(archivePath, digest, cacheRoot, sharedRoot).catch(error => {
			extractions.delete(extractionKey);
			throw error;
		});
		extractions.set(extractionKey, extraction);
	}
	return extraction;
}

async function extractArchive(
	archivePath: string,
	digest: string,
	cacheRoot: string,
	sharedRoot?: string,
): Promise<string> {
	const root = path.join(cacheRoot, digest);
	if (
		sharedRoot &&
		(!resolveRuntimeCachePath(sharedRoot, path.relative(sharedRoot, cacheRoot), "", "private-write") ||
			!resolveRuntimeCachePath(cacheRoot, digest, "", "private-write"))
	) {
		throw unsafeCacheDirectory();
	}
	const openSpecRoot = path.join(root, BUNDLED_OPENSPEC_DIR);
	const marker = path.join(root, COMPLETE_MARKER);
	if (await isPublished(root, marker, digest)) return fs.realpath(openSpecRoot);

	await fs.mkdir(cacheRoot, { recursive: true, mode: sharedRoot ? 0o700 : undefined });
	const { withFileLock }: typeof FileLock = require("@oh-my-pi/pi-utils/file-lock.js");
	await withFileLock(
		// The lock lives beside the content-addressed directory; its path is
		// derived only from the caller's agent directory and the archive digest.
		path.join(cacheRoot, "publish"),
		async () => {
			if (await isPublished(root, marker, digest)) return;
			const members = await readArchive(archivePath, digest);
			const temporary = await fs.mkdtemp(path.join(cacheRoot, ".extract-"));
			try {
				// Never call Archive.extract(): materialize only validated members so
				// no archive entry can select an absolute, parent, or foreign path.
				for (const relative of Array.from(members.keys()).sort()) {
					const member = members.get(relative)!;
					const target = resolveMemberTarget(temporary, relative);
					await fs.mkdir(path.dirname(target), { recursive: true });
					await Bun.write(target, member);
				}
				const missing = await firstMissingMarker(path.join(temporary, BUNDLED_OPENSPEC_DIR));
				if (missing) throw new Error(`Bundled workflow archive is incomplete (${missing})`);
				await fs.writeFile(path.join(temporary, MANIFEST_FILE), manifestContents(members), { flag: "wx" });
				await fs.writeFile(path.join(temporary, COMPLETE_MARKER), digest, { flag: "wx" });
				// Other digest directories may still be in use by older sessions.
				await publishTree(temporary, root, cacheRoot);
			} finally {
				await fs.rm(temporary, { recursive: true, force: true });
			}
		},
		{ retries: 600, retryDelayMs: 100 },
	);

	if (!(await isPublished(root, marker, digest))) {
		throw new Error("Bundled workflow resources could not be published; retry after removing the cache entry.");
	}
	return fs.realpath(openSpecRoot);
}

async function readArchive(archivePath: string, expectedDigest: string): Promise<Map<string, File>> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(archivePath).bytes();
	} catch (error) {
		throw new Error(`Bundled workflow archive is missing (${archivePath}); rebuild omp.`, { cause: error });
	}
	if (bundledWorkflowArchiveDigest(bytes) !== expectedDigest) {
		throw new Error("Bundled workflow archive is stale or damaged; rebuild omp.");
	}
	let members: Map<string, File>;
	try {
		members = await new Bun.Archive(bytes).files();
	} catch (error) {
		throw new Error("Bundled workflow archive is invalid; rebuild omp.", { cause: error });
	}
	if (members.size === 0) throw new Error("Bundled workflow archive is empty; rebuild omp.");
	for (const relative of members.keys()) assertArchiveMember(relative);
	return members;
}

/** Reject anything that is not a relative file path under the OpenSpec directory. */
function assertArchiveMember(relative: string): void {
	if (
		!relative ||
		relative.includes("\0") ||
		relative.includes("\\") ||
		path.posix.isAbsolute(relative) ||
		/^[a-z]:/i.test(relative)
	) {
		throw new Error(`Invalid bundled workflow archive member: ${relative}`);
	}
	const segments = relative.split("/");
	if (segments.length < 2 || segments[0] !== BUNDLED_OPENSPEC_DIR) {
		throw new Error(`Invalid bundled workflow archive member: ${relative}`);
	}
	for (const segment of segments) {
		if (
			segment === "" ||
			segment === "." ||
			segment === ".." ||
			(process.platform === "win32" &&
				(WINDOWS_INVALID_SEGMENT.test(segment) || /[. ]$/.test(segment) || WINDOWS_RESERVED_SEGMENT.test(segment)))
		) {
			throw new Error(`Invalid bundled workflow archive member: ${relative}`);
		}
	}
}

function resolveMemberTarget(root: string, relative: string): string {
	const target = path.resolve(root, ...relative.split("/"));
	const contained = path.relative(root, target);
	if (!contained || contained === ".." || contained.startsWith(`..${path.sep}`) || path.isAbsolute(contained)) {
		throw new Error(`Bundled workflow archive member escapes its root: ${relative}`);
	}
	return target;
}

async function isPublished(root: string, marker: string, digest: string): Promise<boolean> {
	try {
		if ((await fs.readFile(marker, "utf8")) !== digest) return false;
	} catch {
		return false;
	}
	if (await firstMissingMarker(path.join(root, BUNDLED_OPENSPEC_DIR))) return false;
	// A tree published before the manifest existed (or with files deleted or
	// truncated since) fails the full check and is re-extracted.
	const manifest = await readManifest(root);
	if (!manifest) return false;
	for (const entry of manifest) {
		try {
			const stat = await fs.stat(path.join(root, ...entry.relative.split("/")));
			if (!stat.isFile() || stat.size !== entry.size) return false;
		} catch {
			return false;
		}
	}
	return true;
}

interface ManifestEntry {
	readonly relative: string;
	readonly size: number;
}

/** `<relative>\t<size>` lines for every archive member, sorted by path. */
function manifestContents(members: Map<string, File>): string {
	return (
		Array.from(members.keys())
			.sort()
			.map(relative => `${relative}\t${members.get(relative)!.size}`)
			.join("\n") + "\n"
	);
}

async function readManifest(root: string): Promise<readonly ManifestEntry[] | undefined> {
	let text: string;
	try {
		text = await fs.readFile(path.join(root, MANIFEST_FILE), "utf8");
	} catch {
		return undefined;
	}
	const entries: ManifestEntry[] = [];
	const seen = new Set<string>();
	for (const line of text.split("\n")) {
		if (!line) continue;
		const separator = line.indexOf("\t");
		const relative = separator > 0 ? line.slice(0, separator) : "";
		const size = Number(line.slice(separator + 1));
		if (!relative || !Number.isSafeInteger(size) || size < 0 || seen.has(relative)) return undefined;
		try {
			assertArchiveMember(relative);
		} catch {
			return undefined;
		}
		seen.add(relative);
		entries.push({ relative, size });
	}
	return entries.length > 0 ? entries : undefined;
}

/**
 * Move the fully verified `temporary` tree into `root`, keeping any previous
 * tree of the same digest available for rollback until the replacement lands.
 * The previous tree is then deleted (best-effort — a
 * tree still held open on Windows is left for the next prune instead of
 * failing the publish).
 */
async function publishTree(temporary: string, root: string, cacheRoot: string): Promise<void> {
	let stale: string | undefined;
	try {
		stale = path.join(cacheRoot, `.stale-${crypto.randomUUID()}`);
		await fs.rename(root, stale);
	} catch (error) {
		stale = undefined;
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			// Present but not movable (locked): fall back to removing it so the
			// rename below can still land; a failure here propagates.
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	try {
		await fs.rename(temporary, root);
	} catch (error) {
		if (stale) await fs.rename(stale, root).catch(() => {});
		throw error;
	}
	if (stale) await fs.rm(stale, { recursive: true, force: true }).catch(() => {});
	await pruneStaleTrees(cacheRoot).catch(() => {});
}

/**
 * Remove leftovers from repairs and extractions interrupted by a crash, never
 * resource roots another version may still use. Callers hold the publish lock,
 * so no live extraction into this cache root can own an `.extract-` tree here.
 */
async function pruneStaleTrees(cacheRoot: string): Promise<void> {
	const entries = await fs.readdir(cacheRoot, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isDirectory() && (entry.name.startsWith(".stale-") || entry.name.startsWith(".extract-"))) {
			await fs.rm(path.join(cacheRoot, entry.name), { recursive: true, force: true }).catch(() => {});
		}
	}
}

async function firstMissingMarker(root: string): Promise<string | undefined> {
	for (const marker of BUNDLED_OPENSPEC_MARKERS) {
		const target = path.join(root, ...marker.split("/"));
		try {
			const stat = await fs.stat(target);
			if (stat.isFile()) continue;
		} catch {}
		return marker;
	}
	return undefined;
}
