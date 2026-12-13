/**
 * Bundled workflow resources shared by OpenSpec, Superpowers, and the
 * Developer Test Agent.
 *
 * A checkout resolves the known `vendor/<name>` trees directly. Compiled
 * binaries and npm bundles carry one gzip-compressed Bun archive; the first
 * lookup materializes every root under the agent cache and later lookups reuse
 * that root. A source install without `vendor/` (an npm SDK importing `src`)
 * falls back to the single archive emitted beside `dist/`. The cache key is the
 * digest of the compressed archive bytes, and publication renames a fully
 * verified temporary tree into place so concurrent processes never observe a
 * partial extraction.
 *
 * Member and cache paths are never derived from a caller-selected member or
 * archive path: the workflow name selects one of the fixed roots below, and
 * every archive member is validated as a relative path under one of them.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type * as FileLock from "@oh-my-pi/pi-utils/file-lock";
import { isPackagedBuild } from "../utils/packaged-runtime";
import { embeddedBundledWorkflowArchive } from "./bundled-workflows-archive";

/** Roots callers may request; the same names are top-level archive directories. */
export const BUNDLED_WORKFLOW_NAMES = ["openspec", "superpowers", "developer-test-agent"] as const;
export type BundledWorkflowName = (typeof BUNDLED_WORKFLOW_NAMES)[number];

/** Files that prove a vendored or extracted workflow tree is complete before use. */
export const BUNDLED_WORKFLOW_MARKERS: Record<BundledWorkflowName, readonly string[]> = {
	openspec: ["LICENSE", "schemas/spec-driven/schema.yaml", "skills/openspec-new-change/SKILL.md"],
	superpowers: ["LICENSE", "skills/using-superpowers/SKILL.md"],
	"developer-test-agent": [
		"package.json",
		"scripts/local-gitbranch.js",
		"skills/SKILL.md",
		"skills/generate-ut/SKILL.md",
	],
};

const SOURCE_PACKAGE_ROOT = path.resolve(import.meta.dir, "../../../..");
const SOURCE_PACKAGE_DIR = path.resolve(import.meta.dir, "../..");
const SOURCE_ARCHIVE_PATTERN = /^bundled-workflows\.tar.*\.gz$/;
const CACHE_DIRECTORY = path.join("cache", "bundled-workflows");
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

function isBundledWorkflowName(value: string): value is BundledWorkflowName {
	return (BUNDLED_WORKFLOW_NAMES as readonly string[]).includes(value);
}

/**
 * Resolve the absolute directory holding a workflow's `skills`, OpenSpec's
 * schemas, or the Developer Test Agent's runtime scripts.
 *
 * In a checkout this is `vendor/<name>`. In a compiled or bundled artifact it
 * is a verified extraction under `<agentDir>/cache/bundled-workflows/<digest>`.
 */
export async function getBundledWorkflowRoot(name: BundledWorkflowName, agentDir?: string): Promise<string> {
	if (!isBundledWorkflowName(name)) throw new Error(`Unknown bundled workflow: ${String(name)}`);
	if (!isPackagedBuild()) return resolveSourceRoot(name, agentDir);

	const archive = embeddedBundledWorkflowArchive;
	if (!archive) throw new Error("Bundled workflow resources are missing from this build; rebuild omp.");
	if (!DIGEST_PATTERN.test(archive.digest)) throw new Error("Bundled workflow archive has an invalid content digest");
	return resolveArchiveRoot(name, archive.path, archive.digest, cacheRootFor(agentDir));
}

/** Static `dirs` import keeps the build helper free of the pi-utils native barrel. */
function defaultAgentDir(): string {
	return getAgentDir();
}

function cacheRootFor(agentDir: string | undefined): string {
	return path.resolve(agentDir ?? defaultAgentDir(), CACHE_DIRECTORY);
}

async function resolveSourceRoot(name: BundledWorkflowName, agentDir: string | undefined): Promise<string> {
	const root = path.join(SOURCE_PACKAGE_ROOT, "vendor", name);
	const missing = await firstMissingMarker(root, BUNDLED_WORKFLOW_MARKERS[name]);
	if (!missing) return fs.realpath(root);

	// npm ships `src` but not `vendor/`; the release build emits the same single
	// archive beside `dist/cli.js`, so source SDK imports use the identical path.
	const archive = await findSourceArchive();
	if (!archive) {
		throw new Error(
			`Bundled ${name} resources are unavailable: ${root} is incomplete (${missing}) and no ` +
				`${SOURCE_ARCHIVE_PATTERN.source} asset exists in ${path.join(SOURCE_PACKAGE_DIR, "dist")}.`,
		);
	}
	return resolveArchiveRoot(name, archive.path, archive.digest, cacheRootFor(agentDir));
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
const roots = new Map<string, Promise<string>>();

function resolveArchiveRoot(
	name: BundledWorkflowName,
	archivePath: string,
	digest: string,
	cacheRoot: string,
): Promise<string> {
	const extractionKey = `${cacheRoot}\0${digest}`;
	let extraction = extractions.get(extractionKey);
	if (!extraction) {
		extraction = extractArchive(archivePath, digest, cacheRoot).catch(error => {
			extractions.delete(extractionKey);
			throw error;
		});
		extractions.set(extractionKey, extraction);
	}

	const rootKey = `${extractionKey}\0${name}`;
	let resolved = roots.get(rootKey);
	if (!resolved) {
		resolved = extraction
			.then(async base => {
				const root = path.join(base, name);
				const missing = await firstMissingMarker(root, BUNDLED_WORKFLOW_MARKERS[name]);
				if (missing) throw new Error(`Bundled ${name} resources are incomplete (${missing})`);
				return fs.realpath(root);
			})
			.catch(error => {
				roots.delete(rootKey);
				throw error;
			});
		roots.set(rootKey, resolved);
	}
	return resolved;
}

async function extractArchive(archivePath: string, digest: string, cacheRoot: string): Promise<string> {
	const root = path.join(cacheRoot, digest);
	const marker = path.join(root, COMPLETE_MARKER);
	if (await isPublished(root, marker, digest)) return fs.realpath(root);

	await fs.mkdir(cacheRoot, { recursive: true });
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
					if (process.platform !== "win32") {
						const head = new Uint8Array(await member.slice(0, 2).arrayBuffer());
						await fs.chmod(target, hasShebang(head) ? 0o755 : 0o644);
					}
				}
				for (const name of BUNDLED_WORKFLOW_NAMES) {
					const missing = await firstMissingMarker(path.join(temporary, name), BUNDLED_WORKFLOW_MARKERS[name]);
					if (missing) throw new Error(`Bundled workflow archive is incomplete (${missing})`);
				}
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
	return fs.realpath(root);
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

/** Reject anything that is not a relative member of one of the three known roots. */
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
	if (!isBundledWorkflowName(segments[0]!)) {
		throw new Error(`Invalid bundled workflow archive member: ${relative}`);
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
	for (const name of BUNDLED_WORKFLOW_NAMES) {
		if (await firstMissingMarker(path.join(root, name), BUNDLED_WORKFLOW_MARKERS[name])) return false;
	}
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

async function firstMissingMarker(root: string, markers: readonly string[]): Promise<string | undefined> {
	for (const marker of markers) {
		const target = path.join(root, ...marker.split("/"));
		try {
			const stat = await fs.stat(target);
			if (stat.isFile()) continue;
		} catch {}
		return marker;
	}
	return undefined;
}

function hasShebang(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21;
}
