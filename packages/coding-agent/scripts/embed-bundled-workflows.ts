import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	BUNDLED_OPENSPEC_DIR,
	BUNDLED_OPENSPEC_MARKERS,
	bundledWorkflowArchiveDigest,
} from "../src/spec-driven/bundled-workflows";

const packageRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(packageRoot, "../..");
const openSpecRoot = path.join(repoRoot, "vendor", BUNDLED_OPENSPEC_DIR);

/** Module replaced during a build; it is null on disk. */
const PLACEHOLDER = path.join(packageRoot, "src/spec-driven/bundled-workflows-archive.ts");
/** Virtual asset path; Bun emits and embeds the real bytes next to the entry. */
const ARCHIVE_ASSET = path.join(packageRoot, "src/spec-driven/bundled-workflows.tar.gz");

/** OS metadata that is never part of a checked-in workflow tree. */
const SKIPPED_NAMES = new Set([".DS_Store", "Thumbs.db"]);

/** Bun.build gzip level: paid once per binary or bundle build, smaller on every run. */
const GZIP_LEVEL = 9;

let generated: Promise<Record<string, string | Uint8Array>> | undefined;

/**
 * `Bun.build({ files })` entries that add the single bundled-workflow archive
 * as a real file asset and swap it into the placeholder module. Compiled
 * binaries embed it; npm bundles emit it beside `dist/cli.js`. No generated
 * archive is committed, and source execution keeps using `vendor/openspec`.
 */
export function embeddedBundledWorkflowFiles(): Promise<Record<string, string | Uint8Array>> {
	generated ??= generate().catch(error => {
		generated = undefined;
		throw error;
	});
	return generated;
}

async function generate(): Promise<Record<string, string | Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	await collectDirectory(path.join(openSpecRoot, "skills"), `${BUNDLED_OPENSPEC_DIR}/skills`, files);
	await collectDirectory(path.join(openSpecRoot, "schemas"), `${BUNDLED_OPENSPEC_DIR}/schemas`, files);
	files.set(`${BUNDLED_OPENSPEC_DIR}/LICENSE`, await Bun.file(path.join(openSpecRoot, "LICENSE")).bytes());
	for (const marker of BUNDLED_OPENSPEC_MARKERS) {
		if (!files.has(`${BUNDLED_OPENSPEC_DIR}/${marker}`)) {
			throw new Error(`Cannot embed bundled OpenSpec resources: missing ${path.join(openSpecRoot, marker)}`);
		}
	}

	const sorted: Record<string, Uint8Array> = {};
	for (const relative of Array.from(files.keys()).sort()) sorted[relative] = files.get(relative)!;
	const archive = await new Bun.Archive(sorted, { compress: "gzip", level: GZIP_LEVEL }).bytes();
	const digest = bundledWorkflowArchiveDigest(archive);
	return {
		[ARCHIVE_ASSET]: archive,
		[PLACEHOLDER]:
			'import * as path from "node:path";\n' +
			'import bundledWorkflowArchive from "./bundled-workflows.tar.gz" with { type: "file" };\n' +
			"export const embeddedBundledWorkflowArchive: { readonly path: string; readonly digest: string } | null = {\n" +
			"\tpath: path.resolve(import.meta.dir, bundledWorkflowArchive),\n" +
			`\tdigest: ${JSON.stringify(digest)},\n` +
			"};\n",
	};
}

async function collectDirectory(source: string, relative: string, files: Map<string, Uint8Array>): Promise<void> {
	const entries = (await fs.readdir(source, { withFileTypes: true })).sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	for (const entry of entries) {
		if (SKIPPED_NAMES.has(entry.name)) continue;
		const child = path.join(source, entry.name);
		const member = `${relative}/${entry.name}`;
		if (entry.isSymbolicLink()) throw new Error(`Bundled workflow resource is a symlink: ${child}`);
		if (entry.isDirectory()) {
			await collectDirectory(child, member, files);
			continue;
		}
		if (!entry.isFile()) throw new Error(`Unsupported bundled workflow resource: ${child}`);
		files.set(member, await Bun.file(child).bytes());
	}
}
