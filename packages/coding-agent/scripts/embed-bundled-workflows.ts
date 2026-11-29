import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	BUNDLED_WORKFLOW_NAMES,
	BUNDLED_WORKFLOW_SOURCE_MARKERS,
	bundledWorkflowArchiveDigest,
} from "../src/spec-driven/bundled-workflows";

const packageRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(packageRoot, "../..");
const vendorRoot = path.join(repoRoot, "vendor");
const openSpecRoot = path.join(vendorRoot, "openspec");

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
 * archive is committed, and source execution keeps using `vendor/<name>`.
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
	for (const name of BUNDLED_WORKFLOW_NAMES) await assertVendoredRoot(name);

	await collectDirectory(path.join(openSpecRoot, "skills"), "openspec/skills", files);
	await collectDirectory(path.join(openSpecRoot, "schemas"), "openspec/schemas", files);
	await copyFile(path.join(openSpecRoot, "LICENSE"), "openspec/LICENSE", files);
	await copyFile(path.join(openSpecRoot, "package.json"), "openspec/dist/package.json", files);
	files.set("openspec/dist/core/artifact-graph/omp-cli.js", await buildOpenSpecCli());
	files.set(
		"openspec/bin/openspec.js",
		new TextEncoder().encode("import {runCli} from '../dist/core/artifact-graph/omp-cli.js';runCli();\n"),
	);

	await collectDirectory(path.join(vendorRoot, "superpowers", "skills"), "superpowers/skills", files);
	await copyFile(path.join(vendorRoot, "superpowers", "LICENSE"), "superpowers/LICENSE", files);
	await copyFile(path.join(vendorRoot, "superpowers", "package.json"), "superpowers/package.json", files);

	await collectDirectory(
		path.join(vendorRoot, "developer-test-agent", "skills"),
		"developer-test-agent/skills",
		files,
	);
	await collectDirectory(
		path.join(vendorRoot, "developer-test-agent", "scripts"),
		"developer-test-agent/scripts",
		files,
	);
	await copyFile(
		path.join(vendorRoot, "developer-test-agent", "package.json"),
		"developer-test-agent/package.json",
		files,
	);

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

async function assertVendoredRoot(name: (typeof BUNDLED_WORKFLOW_NAMES)[number]): Promise<void> {
	const root = path.join(vendorRoot, name);
	for (const marker of BUNDLED_WORKFLOW_SOURCE_MARKERS[name]) {
		if (await Bun.file(path.join(root, ...marker.split("/"))).exists()) continue;
		throw new Error(`Cannot embed bundled ${name} resources: missing ${path.join(root, marker)}`);
	}
}

/** Build the single-file OpenSpec CLI once, preserving its package-relative lookups. */
async function buildOpenSpecCli(): Promise<Uint8Array> {
	const result = await Bun.build({
		entrypoints: [path.join(openSpecRoot, "src/cli/index.ts")],
		target: "bun",
		format: "esm",
		splitting: false,
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		throw: false,
	});
	if (!result.success || result.outputs.length !== 1) {
		const logs = result.logs.map(log => log.message).join("\n");
		throw new Error(`Bundled OpenSpec CLI build failed:\n${logs}`);
	}
	return new Uint8Array(await result.outputs[0]!.arrayBuffer());
}

async function copyFile(source: string, relative: string, files: Map<string, Uint8Array>): Promise<void> {
	files.set(relative, new Uint8Array(await Bun.file(source).arrayBuffer()));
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
		await copyFile(child, member, files);
	}
}
