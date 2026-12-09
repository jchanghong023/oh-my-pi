import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  visualizerAssets,
  type OpenWikiVisualizerAssetBundle,
} from "./assets.generated.js";

/** Fixed same-origin routes for the four library globals used by client.ts. */
export const VISUALIZER_LIB_ROUTE = {
  forceGraph: "force-graph.js",
  marked: "marked.js",
  purify: "purify.js",
  mermaid: "mermaid.js",
} as const;

export type { OpenWikiVisualizerAssetBundle };

const VENDOR_DIR = new URL("../../assets/visualizer/", import.meta.url);
const STYLES_PATH = fileURLToPath(new URL("./styles.css", import.meta.url));

/**
 * Inter's latin subset, inlined so both live and static pages need no font
 * route and no external font request. The packaging build injects the same
 * @font-face; this copy serves source checkouts.
 */
function localFontFace(base64: string): string {
  return `@font-face{font-family:"Inter";font-style:normal;font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${base64}) format("woff2");}\n`;
}

/**
 * Compile the browser modules from source. Compiled OMP builds never reach
 * this branch: their generated asset table already contains the compiled JS.
 */
async function buildBrowserModules(): Promise<{
  clientJs: string;
  clientLibJs: string;
}> {
  if (typeof Bun === "undefined" || typeof Bun.build !== "function") {
    throw new Error(
      "OpenWiki visualizer assets are not embedded and no Bun build is available",
    );
  }
  const result = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL("./client.ts", import.meta.url)),
      fileURLToPath(new URL("./client-lib.ts", import.meta.url)),
    ],
    target: "browser",
    format: "esm",
    naming: "[name].js",
    // Keep the sibling module as a same-origin import; it resolves to
    // /client-lib.js in live mode and ./client-lib.js in static exports.
    external: ["./client-lib.js"],
  });
  if (!result.success) {
    throw new Error(
      `OpenWiki visualizer client build failed: ${result.logs.map(String).join("; ")}`,
    );
  }
  const outputs = new Map<string, string>();
  for (const output of result.outputs) {
    const name = output.path.split(/[\\/]/).pop();
    if (name !== undefined) outputs.set(name, await output.text());
  }
  const clientJs = outputs.get("client.js");
  const clientLibJs = outputs.get("client-lib.js");
  if (clientJs === undefined || clientLibJs === undefined) {
    throw new Error("OpenWiki visualizer client build produced no modules");
  }
  return { clientJs, clientLibJs };
}

/** Resolve the embedded bundle, falling back to source assets in checkouts. */
export async function loadVisualizerAssets(): Promise<OpenWikiVisualizerAssetBundle> {
  if (visualizerAssets.clientJs !== "") return visualizerAssets;

  const [forceGraphJs, markedJs, purifyJs, mermaidJs, font, stylesCss] =
    await Promise.all([
      readFile(new URL("force-graph.min.js", VENDOR_DIR), "utf8"),
      readFile(new URL("marked.min.js", VENDOR_DIR), "utf8"),
      readFile(new URL("purify.min.js", VENDOR_DIR), "utf8"),
      readFile(new URL("mermaid.min.js", VENDOR_DIR), "utf8"),
      readFile(new URL("inter-latin.woff2", VENDOR_DIR)),
      readFile(STYLES_PATH, "utf8"),
    ]);
  const { clientJs, clientLibJs } = await buildBrowserModules();
  return {
    clientJs,
    clientLibJs,
    stylesCss: localFontFace(font.toString("base64")) + stylesCss,
    forceGraphJs,
    markedJs,
    purifyJs,
    mermaidJs,
  };
}
