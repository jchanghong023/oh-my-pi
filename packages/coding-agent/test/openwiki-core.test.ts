import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OpenWikiIgnore } from "../../../vendor/openwiki/src/agent/openwiki-ignore.js";
import type { HostActiveBeginView } from "../../../vendor/openwiki/src/integrations/core/begin-view.js";
import { OpenWikiLocalShellBackend } from "../src/openwiki/confined-fs-backend.js";
import { createOpenWikiSession, type OpenWikiApprovalScope, type OpenWikiSession } from "../src/openwiki/core.js";
import { type ChangedPathsResponse, listSourcePaths, readSourceFile } from "../src/openwiki/research-tools.js";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const temporaryRoots: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-openwiki-core-"));
	temporaryRoots.push(root);
	return root;
}

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(new TextDecoder().decode(result.stderr) || `git ${args.join(" ")} failed`);
	}
}

async function wikiRepository(): Promise<string> {
	const root = await temporaryDirectory();
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "OpenWiki Test");
	git(root, "config", "user.email", "openwiki@example.test");
	await mkdir(path.join(root, "src"), { recursive: true });
	await writeFile(path.join(root, "README.md"), "Repository README\n", "utf8");
	await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "initial");
	return root;
}

const QUICKSTART_PAGE = { path: "/openwiki/quickstart.md", title: "Quickstart", purpose: "Repository quickstart." };

async function pendingGeneration(session: OpenWikiSession, cwd: string): Promise<{ runId: string; jobId: string }> {
	const begin = (await session.execute("openwiki_begin", { mode: "init" }, { cwd })) as {
		runId?: string;
	};
	if (!begin.runId) throw new Error("openwiki_begin did not return a runId");
	const runId = begin.runId;
	await session.execute(
		"openwiki_submit_plan",
		{
			runId,
			pages: [QUICKSTART_PAGE],
		},
		{ cwd },
	);
	const next = (await session.execute("openwiki_next_page", { runId }, { cwd })) as {
		status: string;
		job?: { id: string };
	};
	if (next.status !== "pending" || !next.job) throw new Error("no pending page job");
	return { runId, jobId: next.job.id };
}

function pageBody(text: string): string {
	return `# Quickstart\n\n${text}\n`;
}

const README_CLAIM = {
	statement: "The repository has a README.",
	evidence: [{ resource: "repo://README.md" }],
};

async function submitPlannedPages(session: OpenWikiSession, cwd: string, runId: string, fresh: boolean) {
	const paths: string[] = [];
	while (true) {
		const next = (await session.execute("openwiki_next_page", { runId }, { cwd })) as
			| { status: "complete" }
			| { status: "pending"; job: { id: string; path: string; title: string } };
		if (next.status === "complete") return paths;
		const { id: jobId, path: pagePath, title } = next.job;
		await session.execute(
			"openwiki_submit_page",
			{
				runId,
				jobId,
				markdown: `# ${title}\n\n${fresh ? "Initial" : "Updated"} repository notes.\n`,
				...(fresh ? { claims: [README_CLAIM] } : {}),
			},
			{ cwd },
		);
		paths.push(pagePath);
	}
}

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("embedded OpenWiki core contract", () => {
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

	test("reads an in-repo symlink to a regular file that source discovery lists", async () => {
		const root = await wikiRepository();
		const linkPath = "src/a-link.ts";
		await symlink(path.join(root, "src", "a.ts"), path.join(root, linkPath), "file");
		git(root, "add", "--", linkPath);
		git(root, "commit", "-q", "-m", "add source link");

		const listed = await listSourcePaths(root, { root, paths: ["src"] });
		expect(listed.paths).toContain(linkPath);

		const read = await readSourceFile(root, { root, path: linkPath });
		expect(read.content).toContain("export const a = 1;");
		expect(read.truncated).toBe(false);
	});

	test("source reads keep rejecting links that cross ignore, directory, or repository boundaries", async () => {
		const root = await wikiRepository();
		const outside = await temporaryDirectory();
		await writeFile(path.join(outside, "outside.ts"), "outside\n", "utf8");
		await writeFile(path.join(root, ".openwikiignore"), "secret.txt\n", "utf8");
		await writeFile(path.join(root, "secret.txt"), "token\n", "utf8");

		await symlink(path.join(outside, "outside.ts"), path.join(root, "outside-link.ts"), "file");
		await symlink(path.join(root, "secret.txt"), path.join(root, "secret-link.ts"), "file");
		await symlink(
			path.join(root, "src"),
			path.join(root, "dir-link"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await symlink(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");

		await expect(readSourceFile(root, { root, path: "outside-link.ts" })).rejects.toThrow(
			/symbolic link|repository/u,
		);
		await expect(readSourceFile(root, { root, path: "secret-link.ts" })).rejects.toThrow(/\.openwikiignore/u);
		await expect(readSourceFile(root, { root, path: "dir-link" })).rejects.toThrow(/regular file/u);
		await expect(readSourceFile(root, { root, path: "escape/a.ts" })).rejects.toThrow(/symbolic link/u);
	});

	test("source path hints ignore a trailing slash", async () => {
		const root = await wikiRepository();

		const withSlash = await listSourcePaths(root, { root, paths: ["src/"] });
		const withoutSlash = await listSourcePaths(root, { root, paths: ["src"] });

		expect(withSlash.paths.length).toBeGreaterThan(0);
		expect(withSlash.paths).toEqual(withoutSlash.paths);
		expect(withSlash.paths).toContain("src/a.ts");
	});

	test.skipIf(process.platform === "win32")(
		"source discovery keeps literal colon filenames without blocking other hints",
		async () => {
			const root = await wikiRepository();
			const colonPath = "a:notes.ts";
			await writeFile(path.join(root, colonPath), "export const notes = true;\n");
			git(root, "add", "--", colonPath);
			const session = createOpenWikiSession();

			await expect(session.execute("openwiki_source_paths", { paths: ["src/"] }, { cwd: root })).resolves.toEqual({
				paths: ["src/a.ts"],
				truncated: false,
			});
			await expect(session.execute("openwiki_source_paths", {}, { cwd: root })).resolves.toMatchObject({
				paths: expect.arrayContaining([colonPath]),
			});
			await expect(
				session.execute("openwiki_read_source", { path: colonPath }, { cwd: root }),
			).resolves.toMatchObject({
				path: colonPath,
				content: "export const notes = true;\n",
			});
		},
	);

	test("a source file exactly at the read limit is complete", async () => {
		const root = await temporaryDirectory();
		const limit = 1024 * 1024;
		await writeFile(path.join(root, "exact.ts"), `first\n${"x".repeat(limit - 6)}`, "utf8");
		await writeFile(path.join(root, "over.ts"), `first\n${"x".repeat(limit - 5)}`, "utf8");

		const exact = await readSourceFile(root, { root, path: "exact.ts", limit: 1 });
		expect(exact.content).toBe("first");
		expect(exact.truncated).toBe(false);

		const oversizeSelected = await readSourceFile(root, { root, path: "exact.ts" });
		expect(oversizeSelected.truncated).toBe(true);

		const over = await readSourceFile(root, { root, path: "over.ts", limit: 1 });
		expect(over.content).toBe("first");
		expect(over.truncated).toBe(true);
	});

	test("a leading ..foo filename at the repository root is inside, not an escape", async () => {
		const root = await temporaryDirectory();
		await writeFile(path.join(root, "..foo.md"), "# dotdot\n", "utf8");
		const source = await readSourceFile(root, { root, path: "..foo.md" });
		expect(source.content).toContain("# dotdot");

		const backend = new OpenWikiLocalShellBackend({ rootDir: root });
		const written = await backend.write("/openwiki/..foo.md", "# written\n");
		expect(written.error).toBeUndefined();
		const read = await backend.readRaw("/openwiki/..foo.md");
		expect(read.data?.content).toContain("# written");
	});

	test("approval observes the canonical Git root from a subdirectory", async () => {
		const root = await temporaryDirectory();
		git(root, "init", "-q", "-b", "main");
		const nested = path.join(root, "packages", "wiki");
		await mkdir(nested, { recursive: true });
		const canonical = await realpath(root);

		const scopes: OpenWikiApprovalScope[] = [];
		const session = createOpenWikiSession();
		await session.execute(
			"openwiki_source_paths",
			{},
			{
				cwd: nested,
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

	test("submit_page cannot use a run authorized for another checkout", async () => {
		const authorized = await wikiRepository();
		const other = await temporaryDirectory();
		git(other, "init", "-q", "-b", "main");
		const session = createOpenWikiSession();
		const { runId, jobId } = await pendingGeneration(session, authorized);

		await expect(
			session.execute(
				"openwiki_submit_page",
				{
					runId,
					jobId,
					markdown: pageBody("Cross checkout body."),
					claims: [README_CLAIM],
				},
				{ cwd: other },
			),
		).rejects.toThrow(/another checkout/u);
		await expect(readFile(path.join(authorized, "openwiki/quickstart.md"), "utf8")).rejects.toThrow();
	});

	test("rejected Claims restore the previous page body and allow a retry", async () => {
		const root = await wikiRepository();
		const docs = path.join(root, "docs");
		await mkdir(docs, { recursive: true });
		await symlink(
			path.join(root, "src"),
			path.join(docs, "shared"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const session = createOpenWikiSession();
		const { runId, jobId } = await pendingGeneration(session, root);
		const page = path.join(root, "openwiki/quickstart.md");
		const priorBody = pageBody("PRIOR BODY");
		await mkdir(path.dirname(page), { recursive: true });
		await writeFile(page, priorBody, "utf8");

		await expect(
			session.execute(
				"openwiki_submit_page",
				{
					runId,
					jobId,
					markdown: pageBody("REJECTED BODY"),
					confirmedClaimIds: ["missing-claim"],
				},
				{ cwd: root },
			),
		).rejects.toThrow(/not owned/u);
		const afterReject = await readFile(page, "utf8").catch(() => "");
		expect(afterReject).not.toContain("REJECTED BODY");

		await expect(
			session.execute(
				"openwiki_submit_page",
				{
					runId,
					jobId,
					markdown: pageBody("UNRESOLVED EVIDENCE BODY"),
					claims: [
						{
							statement: "This claim cites a missing source.",
							evidence: [{ resource: "repo://missing.ts" }],
						},
					],
				},
				{ cwd: root },
			),
		).rejects.toThrow(/resolve/u);
		const afterEvidenceReject = await readFile(page, "utf8").catch(() => "");
		expect(afterEvidenceReject).not.toContain("UNRESOLVED EVIDENCE BODY");

		await expect(
			session.execute(
				"openwiki_submit_page",
				{
					runId,
					jobId,
					markdown: pageBody("UNSAFE EVIDENCE BODY"),
					claims: [
						{
							statement: "This claim cites a repository symlink.",
							evidence: [{ resource: "repo://docs/shared/a.ts" }],
						},
					],
				},
				{ cwd: root },
			),
		).rejects.toThrow(/symbolic link|filesystem alias/u);
		const afterSecurityReject = await readFile(page, "utf8");
		expect(afterSecurityReject).toContain("PRIOR BODY");
		expect(afterSecurityReject).not.toContain("UNSAFE EVIDENCE BODY");
		const nextAfterReject = (await session.execute("openwiki_next_page", { runId }, { cwd: root })) as {
			status: string;
			job?: { id: string };
		};
		expect(nextAfterReject.status).toBe("pending");
		expect(nextAfterReject.job?.id).toBe(jobId);

		await expect(
			session.execute(
				"openwiki_submit_page",
				{
					runId,
					jobId,
					markdown: pageBody("ACCEPTED BODY"),
					claims: [README_CLAIM],
				},
				{ cwd: root },
			),
		).resolves.toMatchObject({ status: "complete" });
		expect(await readFile(page, "utf8")).toContain("ACCEPTED BODY");
		await expect(session.execute("openwiki_finish", { runId }, { cwd: root })).resolves.toMatchObject({
			status: "complete",
		});
		expect(JSON.parse(await readFile(path.join(root, "openwiki/.last-update.json"), "utf8"))).toMatchObject({
			command: "init",
		});
		await expect(readFile(path.join(root, "openwiki/.run.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	for (const sourcePath of [
		" openwiki/metrics.ts",
		...(process.platform === "win32" ? [] : ["openwiki\\metrics.ts"]),
	]) {
		test(`update does not classify ${JSON.stringify(sourcePath)} as generated Wiki content`, async () => {
			const root = await wikiRepository();
			const session = createOpenWikiSession();
			const { runId } = await pendingGeneration(session, root);
			await submitPlannedPages(session, root, runId, true);
			await session.execute("openwiki_finish", { runId }, { cwd: root });
			git(root, "add", "openwiki");
			git(root, "commit", "-qm", "generated Wiki only");
			await expect(session.execute("openwiki_begin", { mode: "update" }, { cwd: root })).resolves.toMatchObject({
				status: "noop",
			});

			const source = path.join(root, sourcePath);
			await mkdir(path.dirname(source), { recursive: true });
			await writeFile(source, "export const metrics = true;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "new source");
			await expect(session.execute("openwiki_begin", { mode: "update" }, { cwd: root })).resolves.toMatchObject({
				status: "active",
				changedPaths: [sourcePath],
			});
		});
	}

	test("fetches truncated update paths from every page's baseline after a partial update", async () => {
		const root = await wikiRepository();
		const session = createOpenWikiSession();
		const otherPage = {
			path: "/openwiki/architecture.md",
			title: "Architecture",
			purpose: "Repository architecture.",
		};
		const { runId: initId } = (await session.execute(
			"openwiki_begin",
			{ mode: "init" },
			{ cwd: root },
		)) as HostActiveBeginView;
		await session.execute(
			"openwiki_submit_plan",
			{ runId: initId, pages: [QUICKSTART_PAGE, otherPage] },
			{ cwd: root },
		);
		await submitPlannedPages(session, root, initId, true);
		await session.execute("openwiki_finish", { runId: initId }, { cwd: root });

		const oldPath = "z-legacy.ts";
		await writeFile(path.join(root, oldPath), "export const legacy = true;\n");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "change older source");
		const { runId: partialId } = (await session.execute(
			"openwiki_begin",
			{ mode: "update" },
			{ cwd: root },
		)) as HostActiveBeginView;
		await session.execute("openwiki_submit_plan", { runId: partialId, pages: [QUICKSTART_PAGE] }, { cwd: root });
		expect(await submitPlannedPages(session, root, partialId, false)).toEqual([QUICKSTART_PAGE.path]);
		await session.execute("openwiki_finish", { runId: partialId }, { cwd: root });

		const newPaths = Array.from({ length: 201 }, (_, index) => `src/page-${String(index).padStart(3, "0")}.ts`);
		await Promise.all(newPaths.map(file => writeFile(path.join(root, file), "export {};\n")));
		git(root, "add", "-A");
		git(root, "commit", "-qm", "change newer source");
		const begin = (await session.execute("openwiki_begin", { mode: "update" }, { cwd: root })) as HostActiveBeginView;
		expect(begin.changedPathsTruncated).toBe(true);
		expect(begin.changedPaths).not.toContain(oldPath);

		const full = (await session.execute(
			"openwiki_changed_paths",
			{ runId: begin.runId },
			{ cwd: root },
		)) as ChangedPathsResponse;
		expect(full.paths).toEqual([...newPaths, oldPath]);
		expect(full.paths).toHaveLength(begin.changedPathCount);
		const expectedPathsByPage = new Map([
			[otherPage.path, [...newPaths, oldPath]],
			[QUICKSTART_PAGE.path, newPaths],
		]);
		expect(begin.pageUpdateWindows).toHaveLength(expectedPathsByPage.size);
		expect(full.pageUpdateWindows).toEqual(
			begin.pageUpdateWindows.map(window => {
				const changedPaths = expectedPathsByPage.get(window.pages[0]);
				if (!changedPaths) throw new Error(`Unexpected page window: ${window.pages.join(", ")}`);
				return {
					baseGitHead: window.baseGitHead,
					pages: window.pages,
					changedPaths,
					fullReview: false,
				};
			}),
		);
	});

	test("finish after source drift preserves pages but requires a new update plan", async () => {
		const root = await wikiRepository();
		const session = createOpenWikiSession();
		const { runId } = await pendingGeneration(session, root);
		await submitPlannedPages(session, root, runId, true);
		await writeFile(path.join(root, "src", "a.ts"), "export const a = 2;\n");

		await expect(session.execute("openwiki_finish", { runId }, { cwd: root })).resolves.toEqual({
			status: "interrupted",
			sourceChanged: true,
		});
		expect(await readFile(path.join(root, QUICKSTART_PAGE.path.slice(1)), "utf8")).toContain(
			"Initial repository notes.",
		);
		expect(JSON.parse(await readFile(path.join(root, "openwiki/.last-update.json"), "utf8"))).toMatchObject({
			status: "interrupted",
		});
		await expect(session.execute("openwiki_begin", { mode: "update" }, { cwd: root })).resolves.toMatchObject({
			status: "active",
			phase: "planning",
			changedPaths: ["src/a.ts"],
		});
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

	test("in-tree aliases recheck ignore and Claims on canonical read targets", async () => {
		const root = await temporaryDirectory();
		await mkdir(path.join(root, "secretDir"), { recursive: true });
		await writeFile(path.join(root, "secretDir", "token.txt"), "ignored secret", "utf8");
		await mkdir(path.join(root, "openwiki", ".claims"), { recursive: true });
		await writeFile(path.join(root, "openwiki", ".claims", "state.json"), '{"private":true}\n', "utf8");
		await writeFile(path.join(root, ".openwikiignore"), "secretDir/\n", "utf8");
		const aliasType = process.platform === "win32" ? "junction" : "dir";
		await symlink(root, path.join(root, "aliasRoot"), aliasType);
		await symlink(path.join(root, "openwiki", ".claims"), path.join(root, "aliasClaims"), aliasType);
		const backend = new OpenWikiLocalShellBackend({
			rootDir: root,
			openWikiIgnore: await OpenWikiIgnore.load(root),
		});

		expect(await backend.read("/aliasRoot/secretDir/token.txt")).toMatchObject({
			error: expect.stringContaining(".openwikiignore"),
		});
		expect(await backend.readRaw("/aliasClaims/state.json")).toMatchObject({
			error: expect.stringContaining("implementation-owned"),
		});
		const listed = await backend.ls("/aliasRoot");
		expect(listed.files?.some(entry => entry.path === "/aliasRoot/secretDir")).toBe(false);
	});

	test("dangling aliases return structured not-found results instead of raw ENOENT", async () => {
		const root = await temporaryDirectory();
		await symlink(
			path.join(root, "missing-dir"),
			path.join(root, "dangling"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const backend = new OpenWikiLocalShellBackend({ rootDir: root });

		expect(await backend.read("/dangling")).toEqual({ error: "file_not_found" });
		expect(await backend.readRaw("/dangling")).toEqual({ error: "file_not_found" });
		expect(await backend.ls("/dangling")).toEqual({ error: "file_not_found" });
		await expect(readSourceFile(root, { root, path: "dangling" })).rejects.toThrow("source path does not exist");
	});
});
