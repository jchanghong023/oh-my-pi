import { describe, expect, test } from "bun:test";
import { isIP } from "node:net";
import { commands } from "../src/cli-commands";
import { parseOpenWikiArgs, parseVisualizeArgs } from "../src/openwiki/visualizer/args.js";
import { nextVisualizePort, VISUALIZER_HOST } from "../../../vendor/openwiki/src/visualize/server.js";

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
		expect(parseVisualizeArgs(["wiki", "--export", "docs/viewer"])).toEqual({
			ok: true,
			args: {
				wikiDir: "wiki",
				port: 4321,
				open: true,
				exportDir: "docs/viewer",
			},
		});
		const equalsForm = parseVisualizeArgs(["--export=docs/viewer"]);
		expect(equalsForm.ok && equalsForm.args.exportDir).toBe("docs/viewer");
		expect(parseVisualizeArgs(["--export", "out", "--port", "5000"])).toEqual({
			ok: false,
			error: "--export cannot be combined with --port or --no-open.",
		});
		expect(parseVisualizeArgs(["--export", "out", "--no-open"])).toEqual({
			ok: false,
			error: "--export cannot be combined with --port or --no-open.",
		});
	});

	test("rejects invalid ports, missing values, extra paths and unknown options", () => {
		expect(parseVisualizeArgs(["--port", "80"])).toEqual({
			ok: false,
			error: "--port must be between 1024 and 65535.",
		});
		expect(parseVisualizeArgs(["--port=70000"]).ok).toBe(false);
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
		expect(commands.filter(entry => entry.name.startsWith("openwiki"))).toHaveLength(1);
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
