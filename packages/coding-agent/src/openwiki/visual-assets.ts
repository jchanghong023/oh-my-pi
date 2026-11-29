import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type * as OpenWikiVisualAssetsScript from "../../scripts/openwiki-visual-assets";
import generatedArchiveText from "./openwiki-resources.generated.txt" with { type: "text" };

const VISUAL_PREFIX = "visual/";
const VISUAL_ASSET_NAMES = ["force-graph.js", "marked.js", "purify.js", "mermaid.js"] as const;

/** Repository root of a checkout; four levels above an installed package's `src/openwiki`. */
const SOURCE_ROOT = path.resolve(import.meta.dir, "../../../..");
const SOURCE_VENDOR_ROOT = path.join(SOURCE_ROOT, "vendor/openwiki");
const SOURCE_SKILLS_ROOT = path.join(SOURCE_VENDOR_ROOT, "skills");
const SOURCE_SKILL_MARKER = "mermaid-diagrams/SKILL.md";

export interface OpenWikiArchive {
	files: ReadonlyMap<string, Blob>;
}

export interface OpenWikiVisualAssets {
	clientJs: string;
	clientLibJs: string;
	stylesCss: string;
	licenseAssets: Record<string, string>;
	browserAssets: Record<string, string>;
}

let archive: Promise<OpenWikiArchive> | undefined;

function isEmbeddedRuntime(): boolean {
	return Boolean(process.env.PI_COMPILED || process.env.PI_BUNDLED);
}

/**
 * Whether this process runs from a checkout containing the vendored OpenWiki sources.
 *
 * npm ships `src` and `scripts` but not `vendor/`, and compiled/bundled builds
 * carry an immutable inlined archive, so only a checkout builds from current
 * sources. Without the marker the shipped `dist` sidecar remains the fallback.
 */
export function hasOpenWikiSourceCheckout(): boolean {
	return (
		!isEmbeddedRuntime() &&
		existsSync(path.join(SOURCE_VENDOR_ROOT, "package.json")) &&
		existsSync(path.join(SOURCE_SKILLS_ROOT, SOURCE_SKILL_MARKER))
	);
}

/** Checkout skills are consumed in place; nothing is copied into the OMP profile. */
export function getOpenWikiSourceSkillsDir(): string {
	return SOURCE_SKILLS_ROOT;
}

/** Embedded archives are immutable; checkout and SDK sidecars may be regenerated. */
export function loadOpenWikiArchive(): Promise<OpenWikiArchive> {
	return isEmbeddedRuntime() ? (archive ??= readOpenWikiArchive()) : readOpenWikiArchive();
}

/** Decode the base64 gzip archive without trusting placeholder content. */
function decodeEmbeddedArchive(text: string): Uint8Array | null {
	if (!/^\s*H4s/.test(text)) return null;
	const normalized = text.replaceAll(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
	const bytes = Buffer.from(normalized, "base64");
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return null;
	return bytes;
}

async function extractEmbeddedArchive(bytes: Uint8Array): Promise<Map<string, Blob>> {
	const files = await new Bun.Archive(bytes).files();
	for (const [name, file] of files) {
		files.set(name, new File([file], name, { type: Bun.file(name).type }));
	}
	return files;
}

async function decodeOpenWikiArchive(text: string): Promise<OpenWikiArchive> {
	const bytes = decodeEmbeddedArchive(text);
	if (!bytes) {
		throw new Error("OpenWiki resources are missing. Run `bun run gen:openwiki-resources` from the repository root.");
	}
	try {
		return { files: await extractEmbeddedArchive(bytes) };
	} catch (error) {
		throw new Error(
			"OpenWiki resources are invalid. Run `bun run gen:openwiki-resources` from the repository root.",
			{ cause: error },
		);
	}
}

async function readOpenWikiArchive(): Promise<OpenWikiArchive> {
	let text = generatedArchiveText;
	// The npm SDK reads the sidecar generated under dist; embedded builds inline it.
	if (!isEmbeddedRuntime()) {
		try {
			text = await Bun.file(new URL("../../dist/openwiki-resources.generated.txt", import.meta.url)).text();
		} catch (cause) {
			throw new Error(
				"OpenWiki resources are missing. Run `bun run gen:openwiki-resources` from the repository root.",
				{ cause },
			);
		}
	}
	return decodeOpenWikiArchive(text);
}

/** Build the visualizer from the checkout's current vendor sources instead of a stale sidecar. */
async function buildOpenWikiSourceArchive(): Promise<OpenWikiArchive> {
	// Resolve in a source checkout only; `createRequire` keeps the build script
	// out of the compiled/bundled module graph while the namespace type keeps the
	// package-local call statically checked.
	const { buildOpenWikiResourceText } = createRequire(import.meta.url)(
		"../../scripts/openwiki-visual-assets",
	) as typeof OpenWikiVisualAssetsScript;
	return decodeOpenWikiArchive(await buildOpenWikiResourceText());
}

async function readVisualAsset(files: ReadonlyMap<string, Blob>, name: string): Promise<string> {
	const file = files.get(`${VISUAL_PREFIX}${name}`);
	const content = file ? await file.text() : "";
	if (!content) throw new Error(`OpenWiki visualizer asset ${name} is missing or invalid.`);
	return content;
}

/** Read the licenses bundled with the browser assets, keyed by their archive-relative name. */
async function readOpenWikiLicenseAssets(files: ReadonlyMap<string, Blob>): Promise<Map<string, string>> {
	const licenses = new Map<string, string>();
	for (const name of [...files.keys()].filter(name => name.startsWith(`${VISUAL_PREFIX}licenses/`)).sort()) {
		licenses.set(name.slice(VISUAL_PREFIX.length), await readVisualAsset(files, name.slice(VISUAL_PREFIX.length)));
	}
	return licenses;
}

/** Render the visualizer payload from an already extracted archive. */
async function renderOpenWikiVisualAssets(files: ReadonlyMap<string, Blob>): Promise<OpenWikiVisualAssets> {
	const licenseAssets = Object.fromEntries(await readOpenWikiLicenseAssets(files));
	const browserAssets: Record<string, string> = {};
	for (const name of VISUAL_ASSET_NAMES) browserAssets[name] = await readVisualAsset(files, name);
	return {
		clientJs: await readVisualAsset(files, "client.js"),
		clientLibJs: await readVisualAsset(files, "client-lib.js"),
		stylesCss: await readVisualAsset(files, "styles.css"),
		licenseAssets,
		browserAssets,
	};
}

/** Load the visualizer from the checkout's current sources or the shipped sidecar. */
export async function getOpenWikiVisualAssets(): Promise<OpenWikiVisualAssets> {
	const { files } = hasOpenWikiSourceCheckout() ? await buildOpenWikiSourceArchive() : await loadOpenWikiArchive();
	return renderOpenWikiVisualAssets(files);
}
