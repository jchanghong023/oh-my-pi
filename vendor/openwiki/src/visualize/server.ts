import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { buildGraph, type WikiGraph } from "./graph.js";
import { CSP, PAGE } from "./page.js";
import { loadVisualizerAssets, VISUALIZER_LIB_ROUTE } from "./assets.js";

export const VISUALIZER_HOST = "127.0.0.1"; // loopback only (never expose the wiki on the network)
export const VISUALIZER_PORT_ATTEMPTS = 20; // ports to try before giving up when the preferred one is busy
const WATCH_DEBOUNCE_MS = 150; // collapse a burst of file-change events into one rebuild
/** Next port to try on EADDRINUSE, or null once the range is exhausted. */
export function nextVisualizePort(port: number, attemptsLeft: number): number | null {
  if (attemptsLeft <= 0 || port >= 65535) return null;
  return port + 1;
}

// All scripts and styles are same-origin, server-owned assets embedded in the
// OMP package; no CDN origin is needed. `style-src` keeps 'unsafe-inline'
// because client.ts writes inline style= attributes for legend swatches and
// sidebar dots; the Inter font is inlined into the stylesheet as a data URI.

/**
 * Inputs for a single visualizer server run. Every field is required: the CLI parser
 * fills the defaults, so the server itself never has to guess.
 */
export interface VisualizeServerOptions {
  /**
   * Resolved absolute path to the wiki directory to serve.
   */
  wikiRoot: string;

  /**
   * Preferred TCP port; the server increments from here when it is already in use.
   */
  port: number;

  /**
   * Whether to open the default browser once the server is listening.
   */
  open: boolean;
}

/*
 * Coverage: the server-lifecycle code below (boot, listen/retry, fs watch,
 * browser launch, banner) needs a live HTTP server, a real filesystem, and a
 * SIGINT to exercise - none reachable from a unit test. Its one piece of pure
 * request logic is extracted into `createRequestHandler` (fully covered), so we
 * exclude the lifecycle glue rather than count it as permanently uncovered.
 */
/* v8 ignore start */
/**
 * Start the visualizer server. Resolves when the server is stopped (SIGINT);
 * exits the process on an unrecoverable listen error, matching the prototype.
 */
export async function runVisualizeServer(
  options: VisualizeServerOptions,
): Promise<void> {
  const { wikiRoot } = options;
  await assertWikiDir(wikiRoot);

  let graph: WikiGraph = {
    root: "",
    generatedAt: "",
    types: [],
    nodes: [],
    edges: [],
  };
  const sseClients = new Set<ServerResponse>();

  // Browser assets are embedded in the OMP package (or built from source in a
  // checkout); they are server-owned data, never user input, loaded once and
  // served verbatim at fixed routes.
  const {
    clientJs,
    clientLibJs,
    stylesCss,
    forceGraphJs,
    markedJs,
    purifyJs,
    mermaidJs,
  } = await loadVisualizerAssets();

  const broadcastReload = (): void => {
    for (const res of sseClients) res.write("event: reload\ndata: 1\n\n");
  };
  const rebuild = async (reason: string): Promise<void> => {
    try {
      graph = await buildGraph(wikiRoot);
      process.stdout.write(
        `  ↻ ${reason}: ${graph.nodes.length} pages, ${graph.edges.length} links\n`,
      );
      broadcastReload();
    } catch (error) {
      process.stderr.write(`  ! rebuild failed: ${(error as Error).message}\n`);
    }
  };

  const server = createServer(
    createRequestHandler({
      // The graph is rebuilt (reassigned) on every file change, so read it live
      // per request rather than capturing a stale snapshot.
      getGraph: () => graph,
      clientJs,
      clientLibJs,
      stylesCss,
      forceGraphJs,
      markedJs,
      purifyJs,
      mermaidJs,
      sseClients,
    }),
  );

  return new Promise<void>((resolve) => {
    process.once("SIGINT", () => {
      process.stdout.write("\n  stopped.\n");
      server.close(() => resolve());
    });
    listen(server, options.port, VISUALIZER_PORT_ATTEMPTS, (boundPort) => {
      const url = `http://${VISUALIZER_HOST}:${boundPort}`;
      void rebuild("initial scan").then(() => {
        startWatch(wikiRoot, rebuild);
        printBanner(wikiRoot, url);
        if (options.open) openBrowser(url);
      });
    });
  });
}
/* v8 ignore stop */

/**
 * Dependencies for the visualizer HTTP request handler. The handler is a pure
 * router over a fixed set of routes; everything it needs is passed in so it can
 * be exercised without booting a real server.
 */
export interface RequestHandlerDeps {
  /**
   * Read the current wiki graph. A getter (not the graph itself) because the
   * server reassigns the graph on every rebuild, and each request must serve the
   * latest one.
   */
  getGraph: () => WikiGraph;

  /**
   * Compiled browser client module, served verbatim at `/client.js`.
   */
  clientJs: string;

  /**
   * Compiled browser client library module, served verbatim at `/client-lib.js`.
   */
  clientLibJs: string;

  /**
   * Visualizer stylesheet, served verbatim at `/styles.css`.
   */
  stylesCss: string;

  /**
   * Pinned UMD library blobs, served at fixed routes from the embedded bundle.
   */
  forceGraphJs: string;
  markedJs: string;
  purifyJs: string;
  mermaidJs: string;

  /**
   * Live set of open Server-Sent-Events responses; the handler registers new
   * `/events` subscribers here and drops them when the connection closes.
   */
  sseClients: Set<ServerResponse>;
}

/**
 * Build the visualizer HTTP request handler. Routing is locked to a fixed set of
 * routes (`/`, `/index.html`, `/client.js`, `/client-lib.js`, `/styles.css`,
 * `/force-graph.js`, `/marked.js`, `/purify.js`, `/mermaid.js`, `/api/graph`,
 * `/events`); no filesystem path is ever derived from `req.url`, and `/` carries
 * the strict Content-Security-Policy. Any other path is a 404.
 */
export function createRequestHandler(
  deps: RequestHandlerDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const { getGraph, clientJs, clientLibJs, stylesCss, sseClients } = deps;
  const libJs = new Map<string, string>([
    [`/${VISUALIZER_LIB_ROUTE.forceGraph}`, deps.forceGraphJs],
    [`/${VISUALIZER_LIB_ROUTE.marked}`, deps.markedJs],
    [`/${VISUALIZER_LIB_ROUTE.purify}`, deps.purifyJs],
    [`/${VISUALIZER_LIB_ROUTE.mermaid}`, deps.mermaidJs],
  ]);

  return (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url === "/" || url === "/index.html") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": CSP,
      });
      res.end(PAGE);
      return;
    }
    if (url === "/client.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(clientJs);
      return;
    }
    if (url === "/client-lib.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(clientLibJs);
      return;
    }
    if (url === "/styles.css") {
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      res.end(stylesCss);
      return;
    }
    if (url === "/api/graph") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(getGraph()));
      return;
    }
    const lib = libJs.get(url);
    if (lib !== undefined) {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(lib);
      return;
    }
    if (url === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write("retry: 2000\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    // Only these fixed routes exist; no filesystem path is ever derived from req.url.
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  };
}

/* v8 ignore start */
/**
 * Fail early with a friendly message when the wiki directory is missing.
 */
async function assertWikiDir(wikiRoot: string): Promise<void> {
  try {
    const info = await stat(wikiRoot);
    if (!info.isDirectory()) {
      throw new Error(`Not a directory: ${wikiRoot}`);
    }
  } catch {
    throw new Error(
      `Wiki directory not found: ${wikiRoot}. Run \`/skill:openwiki\` first, or pass a path.`,
    );
  }
}

/**
 * Try the preferred port, incrementing on EADDRINUSE.
 */
function listen(
  server: Server,
  port: number,
  attemptsLeft: number,
  onReady: (port: number) => void,
): void {
  const onError = (err: NodeJS.ErrnoException): void => {
    const nextPort = nextVisualizePort(port, attemptsLeft);
    if (err.code === "EADDRINUSE" && nextPort !== null) {
      listen(server, nextPort, attemptsLeft - 1, onReady);
    } else if (err.code === "EADDRINUSE" && port >= 65535) {
      process.stderr.write("No free port at or above the requested port.\n");
      process.exit(1);
    } else {
      process.stderr.write(`Failed to start server: ${err.message}\n`);
      process.exit(1);
    }
  };
  server.once("error", onError);
  server.listen(port, VISUALIZER_HOST, () => {
    server.removeListener("error", onError);
    onReady(port);
  });
}

/**
 * Debounced recursive watch of the wiki directory.
 */
function startWatch(
  wikiRoot: string,
  rebuild: (reason: string) => Promise<void>,
): void {
  let timer: NodeJS.Timeout | undefined;
  try {
    watch(wikiRoot, { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => void rebuild("change detected"),
        WATCH_DEBOUNCE_MS,
      );
    });
  } catch {
    process.stdout.write("  (live watch unavailable on this platform)\n");
  }
}

/**
 * Open the default browser without a shell (URL is never interpolated).
 */
function openBrowser(url: string): void {
  const opener: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  execFile(opener[0], opener[1], () => {});
}

/**
 * Print the startup banner: where the wiki lives, the URL, and how to stop.
 */
function printBanner(wikiRoot: string, url: string): void {
  process.stdout.write(`\n  OpenWiki visualizer\n`);
  process.stdout.write(`  wiki:  ${wikiRoot}\n`);
  process.stdout.write(`  open:  \x1b[36m${url}\x1b[0m\n`);
  process.stdout.write(
    `  live:  editing pages under the wiki refreshes the browser\n\n`,
  );
  process.stdout.write(`  Ctrl-C to stop.\n\n`);
}
/* v8 ignore stop */
