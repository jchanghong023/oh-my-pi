import { describe, expect, test } from "bun:test";
import OpenWiki from "../src/commands/openwiki";

function parseVisualizeArgs(...args: string[]) {
	return new OpenWiki(["visualize", ...args], {
		bin: "omp",
		version: "test",
		commands: new Map(),
	}).parseVisualizeArgs();
}

describe("omp openwiki visualize arguments", () => {
	test("defaults to ./openwiki on port 4321 and opens the browser", async () => {
		expect(await parseVisualizeArgs()).toEqual({ wikiDir: "openwiki", port: 4321, open: true, exportDir: null });
	});

	test("accepts a path, both --port forms and --no-open", async () => {
		expect(await parseVisualizeArgs("docs/wiki", "--port", "4400", "--no-open")).toEqual({
			wikiDir: "docs/wiki",
			port: 4400,
			open: false,
			exportDir: null,
		});
		expect((await parseVisualizeArgs("--port=5000")).port).toBe(5000);
	});

	test("accepts both --export forms and rejects export combined with server options", async () => {
		expect((await parseVisualizeArgs("wiki", "--export", "docs/viewer")).exportDir).toBe("docs/viewer");
		expect((await parseVisualizeArgs("--export=docs/viewer")).exportDir).toBe("docs/viewer");
		await expect(parseVisualizeArgs("--export", "out", "--port", "5000")).rejects.toThrow("--port");
		await expect(parseVisualizeArgs("--export", "out", "--no-open")).rejects.toThrow("--no-open");
	});

	test("rejects invalid ports, missing values, extra paths and unknown options", async () => {
		await expect(parseVisualizeArgs("--port", "80")).rejects.toThrow("--port");
		await expect(parseVisualizeArgs("--port=70000")).rejects.toThrow("1024");
		await expect(parseVisualizeArgs("--port")).rejects.toThrow();
		await expect(parseVisualizeArgs("--export")).rejects.toThrow();
		await expect(parseVisualizeArgs("--export=")).rejects.toThrow();
		await expect(parseVisualizeArgs("one", "two")).rejects.toThrow();
		await expect(parseVisualizeArgs("--nope")).rejects.toThrow();
	});

	test("only dispatches the visualize subcommand", async () => {
		const other = new OpenWiki(["ingest"], { bin: "omp", version: "test", commands: new Map() });
		await expect(other.run()).rejects.toThrow("Unknown OpenWiki command: ingest");
	});
});
