/**
 * Build-time generated asset table for the embedded OpenWiki visualizer.
 *
 * The packaging build replaces this file's exported object with the four pinned
 * UMD blobs, the compiled browser modules and the stylesheet (font inlined).
 * The empty strings below are only a source-tree placeholder: `assets.ts`
 * resolves real bytes from `vendor/openwiki/assets/visualizer/` when running
 * from source. Generated builds read no files at runtime.
 */
export interface OpenWikiVisualizerAssetBundle {
	/** Browser ESM (Bun.build) of `client.ts`. */
	clientJs: string;
	/** Browser ESM (Bun.build) of `client-lib.ts`, imported by client.js. */
	clientLibJs: string;
	/** Upstream `styles.css` with a local @font-face for Inter. */
	stylesCss: string;
	/** force-graph 1.49.5 UMD, byte-identical to the upstream pinned asset. */
	forceGraphJs: string;
	/** marked 12.0.2 UMD, byte-identical to the upstream pinned asset. */
	markedJs: string;
	/** DOMPurify 3.4.12 UMD, byte-identical to the upstream pinned asset. */
	purifyJs: string;
	/** Mermaid 11.16.0 UMD, byte-identical to the upstream pinned asset. */
	mermaidJs: string;
}

export const visualizerAssets: OpenWikiVisualizerAssetBundle = {
	clientJs: "",
	clientLibJs: "",
	stylesCss: "",
	forceGraphJs: "",
	markedJs: "",
	purifyJs: "",
	mermaidJs: "",
};
