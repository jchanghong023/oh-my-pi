import { describe, expect, test } from "bun:test";
import { isIP } from "node:net";
import { parseOpenWikiArgs, parseVisualizeArgs } from "../src/openwiki/visualizer/args.js";
import { nextVisualizePort, VISUALIZER_HOST } from "../../../vendor/openwiki/src/visualize/server.js";

function rejectionError(args: string[]): string {
	const result = parseVisualizeArgs(args);
	if (result.ok) throw new Error(`expected rejection: ${args.join(" ")}`);
	return result.error;
}

describe("omp openwiki visualize arguments", () => {
	test("defaults to ./openwiki on port 4321 and opens the browser", () => {
		expect(parseVisualizeArgs([])).toEqual({
			ok: true,
			args: {
				wikiDir: "openwiki",
				port: 4321,
				open: true,
				exportDir: null,
			},
		});
	});

	test("accepts a path, both --port forms and --no-open", () => {
		const result = parseVisualizeArgs(["docs/wiki", "--port", "4400", "--no-open"]);
		expect(result).toEqual({
			ok: true,
			args: {
				wikiDir: "docs/wiki",
				port: 4400,
				open: false,
				exportDir: null,
			},
		});
		expect(parseVisualizeArgs(["--port=5000"])).toEqual({
			ok: true,
			args: {
				wikiDir: "openwiki",
				port: 5000,
				open: true,
				exportDir: null,
			},
		});
	});

	test("accepts both --export forms and rejects export combined with server options", () => {
		const spaced = parseVisualizeArgs(["wiki", "--export", "docs/viewer"]);
		expect(spaced.ok && spaced.args.exportDir).toBe("docs/viewer");
		const equals = parseVisualizeArgs(["--export=docs/viewer"]);
		expect(equals.ok && equals.args.exportDir).toBe("docs/viewer");
		const portConflict = rejectionError(["--export", "out", "--port", "5000"]);
		expect(portConflict).toContain("--export");
		expect(portConflict).toContain("--port");
		const noOpenConflict = rejectionError(["--export", "out", "--no-open"]);
		expect(noOpenConflict).toContain("--export");
		expect(noOpenConflict).toContain("--no-open");
	});

	test("rejects invalid ports, missing values, extra paths and unknown options", () => {
		expect(rejectionError(["--port", "80"])).toContain("--port");
		expect(rejectionError(["--port=70000"])).toContain("1024");
		expect(parseVisualizeArgs(["--port"]).ok).toBe(false);
		expect(parseVisualizeArgs(["--export"]).ok).toBe(false);
		expect(parseVisualizeArgs(["--export="]).ok).toBe(false);
		expect(parseVisualizeArgs(["one", "two"]).ok).toBe(false);
		expect(parseVisualizeArgs(["--nope"]).ok).toBe(false);
	});

	test("only dispatches the visualize subcommand", () => {
		const visualized = parseOpenWikiArgs(["visualize", "--port=4322"]);
		expect(visualized.kind === "visualize" && visualized.args.port).toBe(4322);
		expect(parseOpenWikiArgs([]).kind).toBe("help");
		expect(parseOpenWikiArgs(["--help"]).kind).toBe("help");
		expect(parseOpenWikiArgs(["visualize", "--help"]).kind).toBe("help");
		const badHelp = parseOpenWikiArgs(["link", "--help"]);
		expect(badHelp.kind === "error" && badHelp.error).toContain("Unknown OpenWiki command");
		const other = parseOpenWikiArgs(["ingest"]);
		expect(other.kind === "error" && other.error).toContain("Unknown OpenWiki command");
	});

	test("port retry stops at the valid TCP range and binds loopback only", () => {
		expect(nextVisualizePort(4321, 19)).toBe(4322);
		expect(nextVisualizePort(65534, 19)).toBe(65535);
		expect(nextVisualizePort(65535, 19)).toBeNull();
		expect(nextVisualizePort(4321, 0)).toBeNull();
		expect(isIP(VISUALIZER_HOST)).toBe(4);
		expect(VISUALIZER_HOST.startsWith("127.")).toBe(true);
	});
});
