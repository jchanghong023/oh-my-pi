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

/** Source checkouts read local files; the packaging build replaces this module with the embedded assets. */
export const visualizerAssets: OpenWikiVisualizerAssetBundle | null = null;
