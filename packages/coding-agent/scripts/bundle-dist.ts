#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { embeddedBundledWorkflowFiles } from "./embed-bundled-workflows";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { buildDocsIndexPayload } from "./generate-docs-index";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { embeddedOpenWikiViewerFiles } from "./embed-openwiki-viewer-assets";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";

const packageDir = path.join(import.meta.dir, "..");
const defaultOutDir = path.join(packageDir, "dist");
const docsIndexFilename = "docs-index.generated.txt";
const shebang = "#!/usr/bin/env bun\n";
// Remove old inline-viewer sidecars left in an existing output directory.
const obsoleteHtmlExportAssetPattern =
	/^(?:template-[^.]+\.(?:css|html|js)|tool-views\.generated-[^.]+\.js|(?:marked|highlight)\.min-[^.]+\.js)$/;
const OPENWIKI_VENDOR_ENTRIES = [
	["openwiki-core-entry.ts", "openwiki-core.js"],
	["openwiki-viewer-entry.ts", "openwiki-viewer.js"],
] as const;

// Native/platform dependencies and on-demand model runtimes stay outside the bundle.
const ALWAYS_EXTERNAL = ["@oh-my-pi/pi-natives", "@huggingface/transformers", "fastembed", "onnxruntime-node"];

/**
 * Embeds `@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt` even though the natives package is external. An external
 * text import would be hoisted to a top-level import of `dist/cli.js`, reading the installed addon's notices on every
 * launch instead of only for `omp --license`.
 */
const inlineNativeNoticesPlugin: Bun.BunPlugin = {
	name: "inline-native-notices",
	setup(build) {
		build.onResolve({ filter: /^@oh-my-pi\/pi-natives\/THIRD-PARTY-NOTICES\.txt$/ }, () => ({
			path: path.join(packageDir, "../natives/THIRD-PARTY-NOTICES.txt"),
		}));
	},
};

// Heavy, lazily-used third-party leaf deps. Each is a declared `dependency`, so the
// published package resolves it from node_modules at runtime; bundling only embeds a
// redundant copy that bloats dist/cli.js. NEVER add a patched dependency here — the
// bundle is where a root `patchedDependencies` patch is baked in, so an externalized
// import would load the unpatched npm package in users' installs (currently
// @ark/schema is patched, so it — and arktype, which pulls @ark/schema — stay
// bundled).
// OpenTUI's runtime loader selects the matching optional native npm package.
const RUNTIME_EXTERNAL = ["puppeteer-core", "@babel/parser", "@opentui/core", "@opentui/react", "@termdraw/opentui"];

async function runCommand(command: string[]): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: packageDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
}

async function ensureShebang(cliPath: string): Promise<void> {
	const text = await Bun.file(cliPath).text();
	if (text.startsWith(shebang)) return;
	const withoutExisting = text.startsWith("#!") ? text.slice(text.indexOf("\n") + 1) : text;
	await Bun.write(cliPath, shebang + withoutExisting);
}

function formatBytes(bytes: number): string {
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

async function cleanBundleOutputs(outDir: string): Promise<void> {
	// dist/ is shared with the dev binary (dist/omp); only remove assets
	// emitted by this script.
	let entries: string[];
	try {
		entries = await fs.readdir(outDir);
	} catch (err) {
		if (isEnoent(err)) return;
		throw err;
	}
	await Promise.all(
		entries
			.filter(
				entry =>
					entry === "cli.js" ||
					entry === docsIndexFilename ||
					entry === "openwiki-core.js" ||
					entry === "openwiki-viewer.js" ||
					entry === "openspec-vendor.js" ||
					entry.endsWith(".node") ||
					entry.endsWith(".js.map") ||
					/\.json-[^/]+\.zst$/.test(entry) ||
					/^bundled-workflows\.tar(?:-[^.]+)?\.gz$/.test(entry) ||
					(entry.startsWith("CHANGELOG-") && entry.endsWith(".md")) ||
					obsoleteHtmlExportAssetPattern.test(entry),
			)
			.map(entry => fs.rm(path.join(outDir, entry), { force: true })),
	);
}

/**
 * Build the published copies of the checkout-only OpenWiki entries. The same
 * embedded viewer payload is used as in the CLI and compiled binaries, so an
 * installed SDK never reads the source checkout's asset files.
 */
async function buildOpenWikiVendors(outDir: string): Promise<void> {
	const files = await embeddedOpenWikiViewerFiles();
	for (const [entry, output] of OPENWIKI_VENDOR_ENTRIES) {
		const built = await Bun.build({
			entrypoints: [path.join(packageDir, "scripts", entry)],
			outdir: outDir,
			naming: output,
			target: "bun",
			packages: "external",
			files,
			throw: false,
		});
		if (!built.success) {
			throw new Error(
				`OpenWiki vendor bundle (${output}) failed:\n${built.logs.map(log => log.message).join("\n")}`,
			);
		}
	}
}

/** Builds the npm CLI bundle into `outDir`; release scripts use the package `dist` directory by default. */
export async function bundleDist(outDir: string = defaultOutDir): Promise<void> {
	const cliPath = path.join(outDir, "cli.js");
	const start = Bun.nanoseconds();
	await cleanBundleOutputs(outDir);
	// The npm bundle ships no stats dashboard sources, so embed the dashboard
	// archive the same way compiled binaries do (scripts/build-binary.ts). Reset
	// afterwards to keep the checked-in placeholder empty.
	await runCommand(["bun", "--cwd=../stats", "run", "gen:stats"]);
	// One payload for both consumers: inlined into dist/cli.js via `--define` for
	// the bundled CLI entrypoint, and written to dist/docs-index.generated.txt so
	// SDK consumers importing `@oh-my-pi/pi-coding-agent/*` (TypeScript source, no
	// build-time embed) can still resolve omp:// docs (see src/internal-urls/docs-index.ts).
	try {
		const docsPayload = await buildDocsIndexPayload();
		const openSpec = await Bun.build({
			entrypoints: [path.join(packageDir, "scripts/openspec-vendor-entry.ts")],
			outdir: outDir,
			naming: "openspec-vendor.js",
			target: "bun",
			throw: false,
		});
		if (!openSpec.success) {
			throw new Error(`OpenSpec vendor bundle failed:\n${openSpec.logs.map(log => log.message).join("\n")}`);
		}
		await buildOpenWikiVendors(outDir);
		// Build in-process: the docs embed payload is far larger than Linux's
		// 128KiB per-argv-string cap, so it can never be passed as a CLI
		// `--define` (posix_spawn fails with E2BIG).
		const output = await Bun.build({
			entrypoints: [path.join(packageDir, "src/cli.ts")],
			outdir: outDir,
			target: "bun",
			// Also refreshes `src/.../extension.generated.json`, which SDK consumers of `src` read.
			files: {
				...(await embeddedRelayExtensionFiles()),
				...(await embeddedOpenWikiViewerFiles()),
				...(await embeddedBundledWorkflowFiles()),
			},
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin(), inlineNativeNoticesPlugin],
			external: [...ALWAYS_EXTERNAL, ...RUNTIME_EXTERNAL],
			define: {
				"process.env.PI_BUNDLED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify(docsPayload.payload),
			},
			minify: {
				whitespace: true,
				syntax: true,
				identifiers: true,
				keepNames: true,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`CLI bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		await ensureShebang(cliPath);
		await Bun.write(path.join(outDir, docsIndexFilename), docsPayload.payload);
	} finally {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats:reset"]);
	}
	const stat = await fs.stat(cliPath);
	const elapsedMs = (Bun.nanoseconds() - start) / 1_000_000;
	process.stdout.write(
		`Bundled coding-agent CLI to ${cliPath} (${formatBytes(stat.size)}) in ${elapsedMs.toFixed(0)}ms\n`,
	);
}

if (import.meta.main) await bundleDist();
