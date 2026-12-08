import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	loadVisualizerAssets,
	VISUALIZER_LIB_ROUTE,
	type OpenWikiVisualizerAssetBundle,
} from "./assets.js";
import { buildGraph, type WikiGraph } from "./graph.js";
import { STATIC_PAGE } from "./page.js";

/** Inputs for writing a self-contained static visualizer directory. */
export interface StaticVisualizerExportOptions {
	/** Absolute path to the generated wiki that supplies graph data. */
	wikiRoot: string;

	/** Absolute path to the directory receiving the static app. */
	outputDir: string;

	/** Test seam; production callers use the embedded asset bundle. */
	assets?: OpenWikiVisualizerAssetBundle;
}

/** Summary of the graph captured by one static export. */
export interface StaticVisualizerExportResult {
	outputDir: string;
	graph: WikiGraph;
}

/**
 * Write the visualizer as sibling static files. The client reads ./graph.json
 * and never opens an SSE connection, so the output can be hosted from any
 * subpath without OMP, a network connection, or a CDN.
 */
export async function exportStaticVisualizer(
	options: StaticVisualizerExportOptions,
): Promise<StaticVisualizerExportResult> {
	const [graph, assets] = await Promise.all([
		buildGraph(options.wikiRoot),
		options.assets ? Promise.resolve(options.assets) : loadVisualizerAssets(),
	]);

	await mkdir(options.outputDir, { recursive: true });
	const files: Record<string, string> = {
		"index.html": STATIC_PAGE,
		"client.js": assets.clientJs,
		"client-lib.js": assets.clientLibJs,
		"styles.css": assets.stylesCss,
		[VISUALIZER_LIB_ROUTE.forceGraph]: assets.forceGraphJs,
		[VISUALIZER_LIB_ROUTE.marked]: assets.markedJs,
		[VISUALIZER_LIB_ROUTE.purify]: assets.purifyJs,
		[VISUALIZER_LIB_ROUTE.mermaid]: assets.mermaidJs,
		"graph.json": `${JSON.stringify(graph, null, 2)}\n`,
	};
	await Promise.all(
		Object.entries(files).map(([name, contents]) =>
			writeFile(path.join(options.outputDir, name), contents, "utf8"),
		),
	);

	return { outputDir: options.outputDir, graph };
}
