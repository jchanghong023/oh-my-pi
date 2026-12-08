import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	createOpenWikiSession,
	resolveOpenWikiRepositoryRoot,
	OPENWIKI_OPERATIONS,
	type OpenWikiApprovalScope,
} from "../src/openwiki/core.js";
import { OpenWikiLocalShellBackend } from "../../../vendor/openwiki/src/agent/docs-only-backend.js";
import { readSourceFile } from "../../../vendor/openwiki/src/integrations/core/research-tools.js";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const temporaryRoots: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-openwiki-core-"));
	temporaryRoots.push(root);
	return root;
}

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("embedded OpenWiki core contract", () => {
	test("exposes only upstream raw operations plus filtered research reads", () => {
		expect(OPENWIKI_OPERATIONS).toEqual([
			"openwiki_list_workspaces",
			"openwiki_list_wikis",
			"openwiki_search",
			"openwiki_read",
			"openwiki_begin",
			"openwiki_submit_plan",
			"openwiki_next_page",
			"openwiki_inspect_page_claims",
			"openwiki_submit_page",
			"openwiki_finish",
			"openwiki_source_paths",
			"openwiki_read_source",
			"openwiki_changed_paths",
		]);
	});

	test("rejects unknown operations and out-of-session roots before doing work", async () => {
		const session = createOpenWikiSession();
		const outside = await temporaryDirectory();

		await expect(session.execute("openwiki_delete_everything", {}, { cwd: REPO_ROOT })).rejects.toThrow(
			/Unsupported OpenWiki operation/u,
		);
		await expect(
			session.execute("openwiki_search", { root: outside, query: "anything" }, { cwd: REPO_ROOT }),
		).rejects.toThrow();
	});

	test("rejects malformed lifecycle input strictly", async () => {
		const session = createOpenWikiSession();
		await expect(
			session.execute("openwiki_begin", { root: REPO_ROOT, mode: "destroy", unexpected: true }, { cwd: REPO_ROOT }),
		).rejects.toThrow();
	});

	test("source reads honor .openwikiignore and stay inside the worktree", async () => {
		const root = await temporaryDirectory();
		await mkdir(path.join(root, "src"), { recursive: true });
		await writeFile(path.join(root, ".openwikiignore"), "secret.txt\n", "utf8");
		await writeFile(path.join(root, "secret.txt"), "token", "utf8");
		await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");

		await expect(readSourceFile(root, { root, path: "secret.txt" })).rejects.toThrow(/\.openwikiignore/u);
		await expect(readSourceFile(root, { root, path: "../outside.ts" })).rejects.toThrow(/repository/u);

		const visible = await readSourceFile(root, { root, path: "src/a.ts" });
		expect(visible.content).toContain("export const a = 1;");
		expect(visible.truncated).toBe(false);
	});

	test("canonical root resolver and approval scope use the same real root", async () => {
		const canonical = await realpath(REPO_ROOT);
		expect(await resolveOpenWikiRepositoryRoot(REPO_ROOT)).toBe(canonical);

		const scopes: OpenWikiApprovalScope[] = [];
		const session = createOpenWikiSession();
		await session.execute(
			"openwiki_source_paths",
			{ root: REPO_ROOT },
			{
				cwd: REPO_ROOT,
				approve: async scope => {
					scopes.push(scope);
				},
			},
		);
		expect(scopes).toHaveLength(1);
		expect(scopes[0]?.kind).toBe("read");
		expect(scopes[0]?.roots).toEqual([canonical]);
	});

	test("cancellation is rejected before execution", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			createOpenWikiSession().execute(
				"openwiki_source_paths",
				{ root: REPO_ROOT },
				{ cwd: REPO_ROOT, signal: controller.signal },
			),
		).rejects.toThrow(/cancel/u);
	});

	test("Markdown edits replace literal $-containing text", async () => {
		const root = await temporaryDirectory();
		const backend = new OpenWikiLocalShellBackend({ rootDir: root });
		await backend.write("/openwiki/math.md", "before $$ and $& here\n");
		const result = await backend.edit("/openwiki/math.md", "$&", "literal");
		expect(result.error).toBeUndefined();
		const read = await backend.readRaw("/openwiki/math.md");
		expect(read.data?.content).toContain("before $$ and literal here");
	});
});
