import * as path from "node:path";
import { loadVisualizerAssets } from "../../../vendor/openwiki/src/visualize/assets.js";
import type { OpenWikiVisualizerAssetBundle } from "../src/openwiki/visualizer/assets.generated.js";

const GENERATED_MODULE = path.resolve(import.meta.dir, "../src/openwiki/visualizer/assets.generated.ts");

/** SHA-384 (base64) pinned by upstream `src/visualize/page.ts` at the fixed commit. */
const UPSTREAM_SRI = [
	["force-graph.min.js", "forceGraphJs", "Q7cpDGRIjLb0dIzHOl/cCcP5MM6ixkekYU/M/Y4shUqh7h2IgtwAY7coox/PB0/S"],
	["marked.min.js", "markedJs", "/TQbtLCAerC3jgaim+N78RZSDYV7ryeoBCVqTuzRrFec2akfBkHS7ACQ3PQhvMVi"],
	["purify.min.js", "purifyJs", "piCcpDdJ7qVeK4Tv8Z6Hpcr3ZBIgP16TxQTPVfsLFdZ5uDgwc3Y8Ho7oUnqf12qu"],
	["mermaid.min.js", "mermaidJs", "T/0lMUdJpd2S1ZHtRiofG3htU3xPCrFVeAQ1UUE2TJwlEJSV5NUwn30kP28n238E"],
] as const;

let generated: Promise<Record<string, string | Uint8Array>> | undefined;

/** Render the static replacement module, escaping JS string terminators in UMD blobs. */
function renderGeneratedModule(assets: OpenWikiVisualizerAssetBundle): string {
	const literal = JSON.stringify(assets)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
	return `export const visualizerAssets = ${literal};\n`;
}

/**
 * `Bun.build({ files })` entry that swaps the empty source placeholder for the
 * compiled viewer assets. Compiled binaries and npm bundles then read no files
 * at runtime and share one asset table between live serving and static export.
 */
export function embeddedOpenWikiViewerFiles(): Promise<Record<string, string | Uint8Array>> {
	generated ??= loadVisualizerAssets()
		.then(async assets => {
			// The vendored blobs are valid UTF-8, so re-encoding reproduces the exact
			// bytes upstream hashed; this keeps the pinned integrity check in one path.
			for (const [file, key, digest] of UPSTREAM_SRI) {
				const actual = Buffer.from(
					await crypto.subtle.digest("SHA-384", new TextEncoder().encode(assets[key])),
				).toString("base64");
				if (actual !== digest) {
					throw new Error(`Vendored OpenWiki asset ${file} does not match the pinned upstream SRI`);
				}
			}
			return { [GENERATED_MODULE]: renderGeneratedModule(assets) };
		})
		.catch(error => {
			generated = undefined;
			throw error;
		});
	return generated;
}
