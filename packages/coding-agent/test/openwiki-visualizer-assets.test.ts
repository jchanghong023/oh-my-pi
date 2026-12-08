import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	createRequestHandler,
	type RequestHandlerDeps,
	VISUALIZER_HOST,
} from "../../../vendor/openwiki/src/visualize/server.js";
import { exportStaticVisualizer } from "../../../vendor/openwiki/src/visualize/static-export.js";
import type { OpenWikiVisualizerAssetBundle } from "../../../vendor/openwiki/src/visualize/assets.js";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "omp-openwiki-viewer-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function assetStub(): OpenWikiVisualizerAssetBundle {
	return {
		clientJs: "/* client */",
		clientLibJs: "/* client-lib */",
		stylesCss: "/* styles */",
		forceGraphJs: "/* force-graph */",
		markedJs: "/* marked */",
		purifyJs: "/* purify */",
		mermaidJs: "/* mermaid */",
	};
}

function deps(): RequestHandlerDeps {
	return {
		getGraph: () => ({ root: "wiki", generatedAt: "", types: [], nodes: [], edges: [] }),
		...assetStub(),
		sseClients: new Set(),
	};
}

describe("embedded OpenWiki visualizer assets", () => {
	test("live server serves fixed local routes on loopback and rejects other paths", async () => {
		const server = createServer(createRequestHandler(deps()));
		await new Promise<void>(resolve => server.listen(0, VISUALIZER_HOST, resolve));
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("no port");
		const base = `http://${VISUALIZER_HOST}:${address.port}`;
		try {
			const page = await fetch(base);
			const html = await page.text();
			expect(page.status).toBe(200);
			expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
			expect(html).toContain('<script src="/force-graph.js"></script>');
			expect(html).toContain('<script src="/mermaid.js"></script>');
			expect(html).not.toContain("cdn.jsdelivr.net");
			expect(html).not.toContain("fonts.googleapis.com");

			const lib = await fetch(`${base}/force-graph.js`);
			expect(lib.status).toBe(200);
			expect(await lib.text()).toBe("/* force-graph */");

			// No request path is ever mapped onto a filesystem file.
			expect((await fetch(`${base}/wiki/secret.md`)).status).toBe(404);
			expect((await fetch(`${base}/client.js.map`)).status).toBe(404);
		} finally {
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});

	test("static export writes relative local resources and graph data only in the output dir", async () => {
		const wiki = tempDir();
		const output = path.join(tempDir(), "viewer");
		writeFileSync(path.join(wiki, "Home.md"), "# Home\n\nSee [Index](Index.md).\n");
		writeFileSync(path.join(wiki, "Index.md"), "# Index\n\n```mermaid\ngraph TD\nA-->B\n```\n");

		const result = await exportStaticVisualizer({
			wikiRoot: wiki,
			outputDir: output,
			assets: assetStub(),
		});

		expect(result.graph.nodes.length).toBe(2);
		const names = [
			"index.html",
			"client.js",
			"client-lib.js",
			"styles.css",
			"force-graph.js",
			"marked.js",
			"purify.js",
			"mermaid.js",
			"graph.json",
		] as const;
		for (const name of names) {
			expect(readFileSync(path.join(output, name), "utf8").length).toBeGreaterThan(0);
		}
		const html = readFileSync(path.join(output, "index.html"), "utf8");
		expect(html).toContain('<script src="./force-graph.js"></script>');
		expect(html).toContain('<script src="./mermaid.js"></script>');
		expect(html).not.toContain("https://");
		expect(html).toContain('data-static-export="true"');
		expect(JSON.parse(readFileSync(path.join(output, "graph.json"), "utf8")).nodes).toHaveLength(2);
	});
});
