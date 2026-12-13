/**
 * Coverage for direct Eval calls, current-project isolation, and bundled skill discovery.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import "@oh-my-pi/pi-coding-agent/discovery";
import { saveWikiWorkspaces } from "../../../vendor/openwiki/src/linking/wiki-workspaces";
import { BUNDLED_JCH_SKILL_PROVIDER } from "../src/discovery/bundled-jch";
import { tryParseOpenWikiCell } from "../src/eval/openwiki-bridge";
import { EvalTool } from "../src/tools/eval";
import { loadProvider } from "./helpers/tcodingagen30-discovery-builtin";
import { evalToolSandbox } from "./helpers/codingagen-11";
import { commitFiles, git, initRepo } from "./helpers/tcodingagen38";

const sandbox = evalToolSandbox("openwiki-bridge");

describe("structured OpenWiki eval cells", () => {
	it("accepts only the explicit structured JSON envelope and rejects ordinary code", () => {
		const request = tryParseOpenWikiCell('openwiki({"op":"openwiki_begin","input":{"mode":"init"}})');
		expect(request).toEqual({ op: "openwiki_begin", input: { mode: "init" } });
		for (const code of [
			"openwiki(path)",
			'openwiki({"op":"openwiki_begin","input":{}}) trailing',
			"openwiki({op: 'openwiki_begin'})",
			'const fs = await import("node:fs"); fs.readFile("secret")',
			"print('hello')",
			'openwiki({"op":"openwiki_exec","input":{}})',
			'openwiki({"op":"openwiki_begin","input":[]})',
		]) {
			expect(tryParseOpenWikiCell(code)).toBeUndefined();
		}
	});

	it("explains how to approve an OpenWiki call when no interactive UI is available", async () => {
		await initRepo(sandbox.dir());
		await commitFiles(sandbox.dir(), { "example.ts": "export const example = 1;\n" });
		const call = { language: "js" as const, code: 'openwiki({"op":"openwiki_source_paths","input":{}})' };
		const prompted = new EvalTool(sandbox.session({ "eval.js": true, "tools.approval": { openwiki: "prompt" } }));
		await expect(prompted.execute("prompted", call)).rejects.toThrow(
			"OpenWiki requires approval but no interactive UI is available.\n" +
				"Set tools.approval.openwiki: allow or use an interactive UI to approve the call.",
		);

		const allowed = new EvalTool(sandbox.session({ "eval.js": true, "tools.approval": { openwiki: "allow" } }));
		const result = await allowed.execute("allowed", call);
		const output = result.content[0];
		if (output?.type !== "text") throw new Error("Expected OpenWiki source paths");
		expect(JSON.parse(output.text)).toMatchObject({ paths: ["example.ts"] });
	});

	it("requires an interactive UI for restricted OpenWiki folders even with per-tool allow", async () => {
		await initRepo(sandbox.dir());
		const tool = new EvalTool(
			sandbox.session({
				"eval.js": true,
				"tools.approval": { openwiki: "allow" },
				"tools.restrictedFolders": [sandbox.dir()],
			}),
		);
		await expect(
			tool.execute("restricted", {
				language: "js",
				code: 'openwiki({"op":"openwiki_source_paths","input":{}})',
			}),
		).rejects.toThrow("Use an interactive UI to approve access to the restricted folder.");
	});

	it("refuses generation from a bare Git repository inside a worktree", async () => {
		const outer = path.join(sandbox.dir(), "outer");
		const bare = path.join(outer, "nested.git");
		await fs.mkdir(bare, { recursive: true });
		await initRepo(outer);
		await git(bare, ["init", "-q", "--bare", "-b", "main"]);

		const tool = new EvalTool(sandbox.session({ "eval.js": true }, { cwd: path.join(bare, "refs") }));
		await expect(
			tool.execute("begin", {
				language: "js",
				code: 'openwiki({"op":"openwiki_begin","input":{"mode":"init"}})',
			}),
		).rejects.toThrow("has no work tree");
		await expect(fs.stat(path.join(outer, "openwiki"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("searches only the current project from plain Eval even when another wiki is linked", async () => {
		const current = path.join(sandbox.dir(), "current");
		const other = path.join(sandbox.dir(), "other");
		for (const [root, title] of [
			[current, "Current project"],
			[other, "Other project"],
		]) {
			await fs.mkdir(root, { recursive: true });
			await initRepo(root);
			await commitFiles(root, {
				"openwiki/.last-update.json": "{}\n",
				"openwiki/guide.md": `# ${title}\n\nShared keyword marker.\n`,
			});
		}

		const configDirectory = path.join(sandbox.dir(), "wiki-config");
		await saveWikiWorkspaces([{ name: "linked", roots: [current, other] }], { configDirectory });
		const oldConfig = process.env.OPENWIKI_CONFIG_DIR;
		process.env.OPENWIKI_CONFIG_DIR = configDirectory;
		try {
			const tool = new EvalTool(sandbox.session({ "eval.js": true }, { cwd: path.join(current, "openwiki") }));
			const result = await tool.execute("search", {
				language: "js",
				code: 'openwiki({"op":"openwiki_search","input":{"query":"keyword"}})',
			});
			const output = result.content[0];
			expect(output?.type).toBe("text");
			if (output?.type !== "text") throw new Error("Expected OpenWiki search text");
			const { results } = JSON.parse(output.text);
			expect(results.map((entry: { ref: string[] }) => entry.ref)).toEqual([["openwiki/guide.md#current-project"]]);
			const reference: string = results[0].ref[0];
			const [file, anchor] = reference.split("#");
			await expect(
				tool.execute("other-root", {
					language: "js",
					code: `openwiki(${JSON.stringify({ op: "openwiki_search", input: { query: "keyword", root: other } })})`,
				}),
			).rejects.toThrow("current project");
			await expect(
				tool.execute("linked-workspace", {
					language: "js",
					code: 'openwiki({"op":"openwiki_search","input":{"query":"keyword","workspace":"linked"}})',
				}),
			).rejects.toThrow("current project");

			await fs.writeFile(path.join(configDirectory, "wiki-workspaces.json"), "{");
			const search = await tool.execute("search-invalid-registry", {
				language: "js",
				code: 'openwiki({"op":"openwiki_search","input":{"query":"keyword"}})',
			});
			expect(search.content).toEqual(result.content);
			const page = await tool.execute("read-invalid-registry", {
				language: "js",
				code: `openwiki(${JSON.stringify({ op: "openwiki_read", input: { page: file, sections: [anchor], includeProvenance: true } })})`,
			});
			expect(page.content).toEqual([
				expect.objectContaining({ text: expect.stringContaining("Shared keyword marker") }),
			]);
		} finally {
			if (oldConfig === undefined) delete process.env.OPENWIKI_CONFIG_DIR;
			else process.env.OPENWIKI_CONFIG_DIR = oldConfig;
		}
	});

	it("rejects new OpenWiki calls during Eval teardown", async () => {
		const tool = new EvalTool(
			sandbox.session(
				{},
				{
					assertEvalExecutionAllowed() {
						throw new Error("Eval session is closing");
					},
				},
			),
		);
		await expect(
			tool.execute("closing", {
				language: "js",
				code: 'openwiki({"op":"openwiki_source_paths","input":{}})',
			}),
		).rejects.toThrow("Eval session is closing");
	});

	it("cancels a tracked OpenWiki call when the Eval session closes", async () => {
		await initRepo(sandbox.dir());
		const tool = new EvalTool(
			sandbox.session(
				{},
				{
					trackEvalExecution(execution, controller) {
						controller.abort(new Error("Eval session closed"));
						return execution;
					},
				},
			),
		);
		await expect(
			tool.execute("cancelled", {
				language: "js",
				code: 'openwiki({"op":"openwiki_source_paths","input":{}})',
			}),
		).rejects.toThrow("Eval session closed");
	});

	it("requires JavaScript Eval to be enabled", async () => {
		const tool = new EvalTool(sandbox.session({ "eval.js": false }));
		await expect(
			tool.execute("disabled", {
				language: "js",
				code: 'openwiki({"op":"openwiki_source_paths","input":{}})',
			}),
		).rejects.toThrow("OpenWiki requires JavaScript Eval");
	});

	it("settles an explicitly timed OpenWiki cell at the deadline despite a stalled scan", async () => {
		await initRepo(sandbox.dir());
		vi.useFakeTimers();
		const late = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const tool = new EvalTool(
			sandbox.session(
				{ "eval.js": true },
				{
					trackEvalExecution<T>(execution: Promise<T>): Promise<T> {
						void execution.catch(() => {});
						started.resolve();
						return late.promise.then(() => execution);
					},
				},
			),
		);
		try {
			const run = tool.execute("explicit-deadline", {
				language: "js",
				code: 'openwiki({"op":"openwiki_source_paths","input":{}})',
				timeout: 0.25,
			});
			let settled = false;
			void run.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			await started.promise;
			vi.advanceTimersByTime(999);
			await Promise.resolve();
			expect(settled).toBe(false);
			vi.advanceTimersByTime(1);
			const result = await run;
			expect(settled).toBe(true);
			expect(result.isError).toBe(true);
			const text = result.content.find(block => block.type === "text")?.text ?? "";
			expect(text).toContain("timed out after 1s");
			expect(text).toContain("timeout clamped");
			late.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(result.isError).toBe(true);
			expect(result.details?.cells?.[0]?.status).toBe("error");
		} finally {
			late.resolve();
			vi.useRealTimers();
		}
	});
});

describe("bundled skill discovery", () => {
	it("provides openwiki as a normal manual-only bundled skill", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openwiki-skill-"));
		try {
			const skills = await loadProvider<{ name: string; frontmatter?: Record<string, unknown> }>(
				skillCapability.id,
				BUNDLED_JCH_SKILL_PROVIDER,
				{ cwd: agentDir, home: agentDir, repoRoot: null, agentDir },
			);
			const openwiki = skills.find(skill => skill.name === "openwiki");
			expect(openwiki).toBeDefined();
			expect(openwiki?.frontmatter?.disableModelInvocation).toBe(true);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});
