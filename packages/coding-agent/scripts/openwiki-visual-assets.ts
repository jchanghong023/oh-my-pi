import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

const packageDir = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(packageDir, "..", "..");
const vendorRoot = path.join(repoRoot, "vendor/openwiki");

/** A package whose license closure is collected, resolved from the package that imports it. */
interface LicenseRoot {
	readonly name: string;
	readonly from: string;
}

/** Absolute Bun.build overlay key for the tracked empty placeholder. */
export const openWikiResourceFile = path.join(packageDir, "src/openwiki/openwiki-resources.generated.txt");
/** Absolute Bun.build overlay key for the CLI notices text import. */
export const cliNoticesFile = path.join(packageDir, "THIRD-PARTY-NOTICES.txt");
const sourceResourceFile = path.join(packageDir, "dist/openwiki-resources.generated.txt");

/** Browser libraries shipped beside the client so the visualizer never reaches the network. */
const BROWSER_DEPENDENCIES = ["force-graph", "openwiki-marked", "dompurify", "mermaid"] as const;

/**
 * Runtime libraries bundled into the standalone executable for OpenWiki generation. Resolve each from the package
 * that imports it so nested node_modules layouts keep the version the bundle actually embedded.
 */
const RUNTIME_DEPENDENCIES: readonly LicenseRoot[] = [
	// Published runtime dependencies; external in the npm bundle.
	{ name: "@langchain/core", from: packageDir },
	{ name: "@langchain/openai", from: packageDir },
	{ name: "deepagents", from: vendorRoot },
	{ name: "langchain", from: vendorRoot },
	{ name: "zod", from: vendorRoot },
	// Build-time devDependencies bundled into openwiki-vendor.js.
	{ name: "marked", from: vendorRoot },
	{ name: "yaml", from: vendorRoot },
];

/**
 * Header separating the checked-in CLI notices from the generated OpenWiki runtime licenses. `marked` and `yaml`
 * are build-time devDependencies bundled into `openwiki-vendor.js`, not packages the npm CLI installs.
 */
const OPENWIKI_RUNTIME_NOTICES_HEADER = `-------------------------------------------------------------------------------
OPENWIKI RUNTIME LIBRARIES
==========================

The standalone omp executable embeds these OpenWiki generation libraries. The
npm CLI resolves its published runtime packages (@langchain/core,
@langchain/openai, deepagents, langchain, zod) and their dependencies from the
installed packages, and bundles marked and yaml into openwiki-vendor.js.`;

const TAR_BLOCK_SIZE = 512;
const TAR_SIZE_OFFSET = 124;
const TAR_SIZE_LENGTH = 12;
const TAR_MTIME_OFFSET = 136;
const TAR_MTIME_LENGTH = 12;
const TAR_CHECKSUM_OFFSET = 148;
const TAR_CHECKSUM_LENGTH = 8;

async function filesUnder(root: string, prefix = ""): Promise<Record<string, string>> {
	const entries: Record<string, string> = {};
	for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
		const name = path.posix.join(prefix, entry.name);
		if (entry.isDirectory()) Object.assign(entries, await filesUnder(root, name));
		else if (entry.isFile()) entries[name] = await readFile(path.join(root, name), "utf8");
	}
	return entries;
}

/** Resolve from the importing package, including nested or hoisted Bun node_modules layouts. */
function packageDirectory(name: string, from: string): string {
	let dir = from;
	for (;;) {
		const candidate = path.join(dir, "node_modules", name);
		if (existsSync(path.join(candidate, "package.json"))) return candidate;
		const parent = path.dirname(dir);
		if (parent === dir) throw new Error(`Cannot resolve ${name} from ${from}; run bun install`);
		dir = parent;
	}
}

/** Collect license and notice files for each dependency closure, keyed by package label. */
async function packageLicenses(roots: readonly LicenseRoot[]): Promise<Record<string, string>> {
	const notices: Record<string, string> = {};
	const visited = new Set<string>();
	async function visit(name: string, from: string, optional = false): Promise<void> {
		let dir: string;
		try {
			dir = await realpath(packageDirectory(name, from));
		} catch (error) {
			if (optional) return;
			throw error;
		}
		if (visited.has(dir)) return;
		visited.add(dir);
		const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as {
			name: string;
			version: string;
			license?: string;
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
		};
		const label = `${pkg.name}@${pkg.version}`;
		const files = (await readdir(dir)).filter(file => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(file));
		let content = `${label}\nLicense: ${pkg.license ?? "see included notices"}\n`;
		for (const file of files.sort())
			content += `\n--- ${file} ---\n${await readFile(path.join(dir, file), "utf8")}\n`;
		notices[label] = content;
		for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) await visit(dep, dir);
		for (const dep of Object.keys(pkg.optionalDependencies ?? {}).sort()) await visit(dep, dir, true);
	}
	for (const root of roots) await visit(root.name, root.from);
	return notices;
}

/** Include license and notice files for the embedded browser dependency closure. */
async function browserLicenses(): Promise<Record<string, string>> {
	const notices: Record<string, string> = {};
	const licenses = await packageLicenses(BROWSER_DEPENDENCIES.map(name => ({ name, from: packageDir })));
	for (const [label, content] of Object.entries(licenses))
		notices[`licenses/${label.replaceAll("/", "_")}.txt`] = content;
	return notices;
}

/**
 * CLI notices text for the build overlay: the checked-in notices plus the licenses of the OpenWiki runtime libraries
 * the standalone executable embeds. `--license` stays a lazy import, so this adds no startup work.
 */
export async function buildCliNoticesText(): Promise<string> {
	const base = (await readFile(cliNoticesFile, "utf8")).trimEnd();
	const licenses = await packageLicenses(RUNTIME_DEPENDENCIES);
	const sections = Object.keys(licenses)
		.sort()
		.map(label => licenses[label]!.trimEnd());
	if (sections.length === 0) return `${base}\n`;
	return `${base}\n\n${OPENWIKI_RUNTIME_NOTICES_HEADER}\n\n${sections.join("\n\n")}\n`;
}

/** Build the upstream visualizer module for the browser. */
async function browserScript(entry: string): Promise<string> {
	const output = await Bun.build({
		entrypoints: [path.join(vendorRoot, "src/visualize", entry)],
		target: "browser",
		format: "esm",
	});
	if (!output.success)
		throw new Error(`OpenWiki browser bundle failed: ${output.logs.map(log => log.message).join("\n")}`);
	return output.outputs[0]!.text();
}

function readTarOctal(bytes: Uint8Array, offset: number, length: number): number {
	const value = Buffer.from(bytes.subarray(offset, offset + length))
		.toString("ascii")
		.replace(/\0.*$/, "")
		.trim();
	return value ? Number.parseInt(value, 8) : 0;
}

function writeTarOctal(bytes: Uint8Array, offset: number, length: number, value: number): void {
	const octal = value.toString(8);
	if (octal.length >= length) throw new Error(`Tar value ${value} does not fit in ${length} bytes`);
	bytes.fill(0x30, offset, offset + length - 1);
	bytes.set(Buffer.from(octal), offset + length - 1 - octal.length);
	bytes[offset + length - 1] = 0;
}

/** Zero timestamps and recompute checksums so identical inputs produce identical archive bytes. */
function normalizeEmbeddedTarMetadata(bytes: Uint8Array): void {
	for (let offset = 0; offset + TAR_BLOCK_SIZE <= bytes.length;) {
		const header = bytes.subarray(offset, offset + TAR_BLOCK_SIZE);
		if (header.every(byte => byte === 0)) return;
		const size = readTarOctal(header, TAR_SIZE_OFFSET, TAR_SIZE_LENGTH);
		writeTarOctal(header, TAR_MTIME_OFFSET, TAR_MTIME_LENGTH, 0);
		header.fill(0x20, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_LENGTH);
		let checksum = 0;
		for (const byte of header) checksum += byte;
		const checksumOctal = checksum.toString(8).padStart(6, "0");
		if (checksumOctal.length > 6) throw new Error(`Tar checksum ${checksum} exceeds the header field`);
		header.set(Buffer.from(checksumOctal), TAR_CHECKSUM_OFFSET);
		header[TAR_CHECKSUM_OFFSET + 6] = 0;
		header[TAR_CHECKSUM_OFFSET + 7] = 0x20;
		offset += TAR_BLOCK_SIZE * (1 + Math.ceil(size / TAR_BLOCK_SIZE));
		if (offset > bytes.length) throw new Error("Tar entry extends beyond the archive");
	}
}

async function buildEmbeddedArchive(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
	const sorted: Record<string, Uint8Array> = {};
	for (const name of [...files.keys()].sort()) sorted[name] = files.get(name)!;
	const tar = await new Bun.Archive(sorted).bytes();
	normalizeEmbeddedTarMetadata(tar);
	return Buffer.from(Bun.gzipSync(tar, { level: 9 })).toString("base64");
}

/** One archive feeds both the visualizer assets and the generation-only runtime skills. */
export async function buildOpenWikiResourceText(): Promise<string> {
	const visual: Record<string, string> = {
		"client.js": await browserScript("client.ts"),
		"client-lib.js": await browserScript("client-lib.ts"),
		"styles.css": await readFile(path.join(vendorRoot, "src/visualize/styles.css"), "utf8"),
		"force-graph.js": await readFile(
			path.join(packageDirectory("force-graph", packageDir), "dist/force-graph.min.js"),
			"utf8",
		),
		"marked.js": await readFile(path.join(packageDirectory("openwiki-marked", packageDir), "marked.min.js"), "utf8"),
		"purify.js": await readFile(path.join(packageDirectory("dompurify", packageDir), "dist/purify.min.js"), "utf8"),
		"mermaid.js": await readFile(path.join(packageDirectory("mermaid", packageDir), "dist/mermaid.min.js"), "utf8"),
		"licenses/openwiki.txt": await readFile(path.join(vendorRoot, "LICENSE"), "utf8"),
		...(await browserLicenses()),
	};
	const skills = await filesUnder(path.join(vendorRoot, "skills"));
	const files = new Map<string, Uint8Array>();
	for (const [name, content] of Object.entries(skills)) files.set(`skills/${name}`, Buffer.from(content));
	for (const [name, content] of Object.entries(visual)) files.set(`visual/${name}`, Buffer.from(content));
	return buildEmbeddedArchive(files);
}

/** Publish the source sidecar in one rename. */
async function writeOpenWikiResources(archive: string): Promise<void> {
	await mkdir(path.dirname(sourceResourceFile), { recursive: true });
	const temporary = `${sourceResourceFile}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, archive, { flag: "wx" });
		await rename(temporary, sourceResourceFile);
	} finally {
		await rm(temporary, { force: true });
	}
}

if (import.meta.main) {
	// No top-level await: a source checkout loads this module synchronously from
	// the visualizer, and Bun cannot require an async module.
	void (async () => {
		const postinstall = process.argv.includes("--if-present");
		// CNB builds the embedded archive itself and does not need the source copy.
		if (postinstall && process.env.OMP_SKIP_OPENWIKI_POSTINSTALL === "1") return;
		if (postinstall && !existsSync(path.join(vendorRoot, "package.json"))) {
			console.warn("OpenWiki sources are missing; use a complete OMP checkout to build OpenWiki resources.");
			return;
		}
		await writeOpenWikiResources(await buildOpenWikiResourceText());
	})().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
