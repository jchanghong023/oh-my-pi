import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildGraph, type WikiGraph } from "./graph.js";
import { STATIC_PAGE } from "./page.js";

import { loadVisualizerAssets, VISUALIZER_LIB_ROUTE, type OpenWikiVisualizerAssetBundle } from "./assets.js";

/** Inputs for writing a self-contained static visualizer directory. */
export interface StaticVisualizerExportOptions {
  /** Absolute path to the generated wiki that supplies graph data. */
  wikiRoot: string;

  /** Absolute path to the directory receiving the static app. */
  outputDir: string;

  /** Test seam; production callers load the compiled browser modules. */
  assets?: OpenWikiVisualizerAssetBundle;
}

/** Summary of the graph captured by one static export. */
export interface StaticVisualizerExportResult {
  outputDir: string;
  graph: WikiGraph;
}

/**
 * Write the visualizer as sibling static files. The client reads ./graph.json and
 * never opens an SSE connection, so the output can be hosted without OpenWiki.
 */
export async function exportStaticVisualizer(
  options: StaticVisualizerExportOptions,
): Promise<StaticVisualizerExportResult> {
  const [graph, assets] = await Promise.all([
    buildGraph(options.wikiRoot),
    options.assets ? Promise.resolve(options.assets) : loadVisualizerAssets(),
  ]);

  await mkdir(options.outputDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(options.outputDir, "index.html"), STATIC_PAGE, "utf8"),
    writeFile(
      path.join(options.outputDir, "client.js"),
      assets.clientJs,
      "utf8",
    ),
    writeFile(
      path.join(options.outputDir, "client-lib.js"),
      assets.clientLibJs,
      "utf8",
    ),
    writeFile(
      path.join(options.outputDir, "styles.css"),
      assets.stylesCss,
      "utf8",
    ),
    writeFile(path.join(options.outputDir, VISUALIZER_LIB_ROUTE.forceGraph), assets.forceGraphJs, "utf8"),
    writeFile(path.join(options.outputDir, VISUALIZER_LIB_ROUTE.marked), assets.markedJs, "utf8"),
    writeFile(path.join(options.outputDir, VISUALIZER_LIB_ROUTE.purify), assets.purifyJs, "utf8"),
    writeFile(path.join(options.outputDir, VISUALIZER_LIB_ROUTE.mermaid), assets.mermaidJs, "utf8"),
    writeFile(
      path.join(options.outputDir, "graph.json"),
      `${JSON.stringify(graph, null, 2)}\n`,
      "utf8",
    ),
  ]);

  return { outputDir: options.outputDir, graph };
}
