import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type OpenSpecRequest, runBundledOpenSpec } from "../../src/spec-driven/openspec-core";

function runOpenSpec(cwd: string, request: OpenSpecRequest): Promise<unknown> {
	return runBundledOpenSpec(cwd, undefined, request);
}

async function withFixture(run: (fixture: string) => Promise<void>): Promise<void> {
	const temp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openspec-core-"));
	try {
		await run(await fs.realpath(temp));
	} finally {
		await fs.rm(temp, { recursive: true, force: true });
	}
}

const customSchema = `name: core-test-flow
version: 1
artifacts:
  - id: checklist
    generates: work/{first,second}/**/*.md
    description: Tasks for the custom workflow
    template: checklist.md
apply:
  requires: [checklist]
  tracks: work/{first,second}/**/*.md
`;

test("resolves roots from the supplied cwd without implicit initialization", async () => {
	await withFixture(async fixture => {
		const project = path.join(fixture, "project");
		const nested = path.join(project, "src");
		await fs.mkdir(nested, { recursive: true });

		for (const action of ["context", "doctor", "schemas", "templates"] as const) {
			expect(await runOpenSpec(nested, { action })).toMatchObject({ error: { code: "no_openspec_root" } });
		}
		expect(await runOpenSpec(nested, { action: "new_change", change: "add-ui" })).toMatchObject({
			error: { code: "no_openspec_root" },
		});
		expect(await fs.readdir(nested)).toEqual([]);
		expect(await fs.readdir(project)).toEqual(["src"]);

		const configPath = path.join(project, "openspec", "config.yaml");
		expect(await runOpenSpec(project, { action: "init" })).toEqual({
			root: { path: project, source: "nearest" },
			configPath,
			changed: true,
		});
		const config = await fs.readFile(configPath, "utf8");
		expect(config).toContain("schema: spec-driven");
		expect(config).toContain("Language: Simplified Chinese");
		expect(await fs.readFile(path.join(project, "openspec", "changes", "archive", ".gitkeep"), "utf8")).toBe("");
		expect(await runOpenSpec(nested, { action: "context" })).toMatchObject({
			root: { path: project, role: "openspec_root" },
		});
		expect(await runOpenSpec(nested, { action: "doctor" })).toMatchObject({ root: { healthy: true }, configPath });
		expect(await runOpenSpec(nested, { action: "templates" })).toMatchObject({
			schemaName: "spec-driven",
			templates: { proposal: { path: expect.stringMatching(/proposal\.md$/u) } },
		});

		await fs.writeFile(configPath, "schema: spec-driven\ncontext: Project-owned instructions\n");
		expect(await runOpenSpec(project, { action: "init" })).toMatchObject({ changed: false });
		expect(await fs.readFile(configPath, "utf8")).toBe("schema: spec-driven\ncontext: Project-owned instructions\n");
	});
});

test("creates schema metadata and counts custom tracked artifacts in the selected root", async () => {
	await withFixture(async project => {
		await runOpenSpec(project, { action: "init" });
		const schemaDir = path.join(project, "openspec", "schemas", "core-test-flow");
		await fs.mkdir(path.join(schemaDir, "templates"), { recursive: true });
		await fs.writeFile(path.join(schemaDir, "schema.yaml"), customSchema);
		await fs.writeFile(path.join(schemaDir, "templates", "checklist.md"), "## Custom workflow checklist\n");
		const cwd = path.join(project, "openspec", "schemas");
		expect(await runOpenSpec(cwd, { action: "schemas" })).toMatchObject({
			schemas: expect.arrayContaining([
				{ name: "core-test-flow", source: "project", description: "", artifacts: ["checklist"] },
			]),
		});

		const change = "draft-feature";
		const changeDir = path.join(project, "openspec", "changes", change);
		const meta = path.join(changeDir, ".openspec.yaml");
		expect(await runOpenSpec(cwd, { action: "new_change", change, schema: "core-test-flow" })).toMatchObject({
			change: { id: change, path: changeDir, metadataPath: meta, schema: "core-test-flow" },
		});
		expect(await fs.readFile(meta, "utf8")).toContain("schema: core-test-flow");
		expect(await fs.readdir(changeDir)).toEqual([".openspec.yaml"]);
		expect(await runOpenSpec(cwd, { action: "instructions", change, artifact: "checklist" })).toMatchObject({
			template: "## Custom workflow checklist\n",
			changeDir,
		});
		await fs.mkdir(path.join(changeDir, "work", "first", "nested"), { recursive: true });
		const taskFile = path.join(changeDir, "work", "first", "nested", "todo.md");
		await fs.writeFile(taskFile, "## 1. Work\n\n- [x] 1.1 Done\n- [ ] 1.2 Remaining\n");
		const metadataTime = new Date("2024-01-01T00:00:00.000Z");
		const taskTime = new Date("2024-02-01T00:00:00.000Z");
		await fs.utimes(meta, metadataTime, metadataTime);
		await fs.utimes(taskFile, taskTime, taskTime);
		expect(await runOpenSpec(cwd, { action: "status", change })).toMatchObject({
			schemaName: "core-test-flow",
			artifacts: [{ id: "checklist", status: "done" }],
		});
		expect(await runOpenSpec(cwd, { action: "list", kind: "changes" })).toMatchObject({
			changes: [{ name: change, totalTasks: 2, completedTasks: 1, lastModified: taskTime.toISOString() }],
		});
		expect(await runOpenSpec(cwd, { action: "validate", kind: "change", id: change })).toMatchObject({
			items: [{ id: change, valid: true }],
		});

		const broken = path.join(project, "openspec", "changes", "broken");
		await fs.mkdir(broken);
		await fs.writeFile(path.join(broken, ".openspec.yaml"), "schema: [");
		expect(await runOpenSpec(cwd, { action: "status" })).toMatchObject({
			changes: [
				{ changeName: "broken", status: [{ severity: "error", code: "change_error" }] },
				{ changeName: change, artifacts: [{ id: "checklist", status: "done" }] },
			],
		});
	});
});

test("fast requires the spec delta before planning tasks or starting implementation", async () => {
	await withFixture(async project => {
		await runOpenSpec(project, { action: "init" });
		const change = "adjust-default";
		const changeDir = path.join(project, "openspec", "changes", change);
		expect(await runOpenSpec(project, { action: "new_change", change, schema: "fast" })).toMatchObject({
			change: { schema: "fast" },
		});
		expect(await runOpenSpec(project, { action: "status", change })).toMatchObject({
			artifacts: [
				{ id: "specs", status: "ready" },
				{ id: "tasks", status: "blocked" },
			],
		});
		const apply = () => runOpenSpec(project, { action: "instructions", change, artifact: "apply" });
		expect(await apply()).toMatchObject({ state: "blocked", missingArtifacts: ["specs", "tasks"] });

		const taskPath = path.join(changeDir, "tasks.md");
		await Bun.write(taskPath, "# Tasks\n\n## 1. Output\n\n- [ ] 1.1 Set and verify the default output format\n");
		expect(await apply()).toMatchObject({ state: "blocked", missingArtifacts: ["specs"] });

		const relativePath = "specs/cli/output/spec.md";
		const specPath = path.join(changeDir, relativePath);
		expect(
			await runOpenSpec(project, { action: "artifact_path", change, artifact: "specs", path: relativePath }),
		).toMatchObject({ path: specPath, exists: false });
		await Bun.write(
			specPath,
			"# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Default output\n" +
				"The CLI MUST output plain text by default.\n\n#### Scenario: No output flag\n" +
				"- **WHEN** no output flag is supplied\n- **THEN** the CLI outputs plain text\n",
		);
		expect(await apply()).toMatchObject({
			state: "ready",
			contextFiles: { specs: [specPath], tasks: [taskPath] },
			tasks: [{ done: false, sourcePath: taskPath, line: 5 }],
		});
	});
});

test("reads nested specs in full or as an overview and validates a selected collection", async () => {
	await withFixture(async project => {
		await runOpenSpec(project, { action: "init" });
		const id = "platform/session";
		const specDir = path.join(project, "openspec", "specs", id);
		const specPath = path.join(specDir, "spec.md");
		const markdown = [
			"# Session",
			"",
			"## Purpose",
			"",
			"Preserve the author's preferences between local editing sessions.",
			"",
			"## Requirements",
			"",
			"### Requirement: Save settings",
			"Preferences SHALL be saved on exit.",
			"",
			"#### Scenario: Closing",
			"- **WHEN** the author exits",
			"- **THEN** their preferences are saved",
			"",
		].join("\n");
		await fs.mkdir(specDir, { recursive: true });
		await fs.writeFile(specPath, markdown);
		await runOpenSpec(project, { action: "new_change", change: "missing-deltas" });

		expect(await runOpenSpec(specDir, { action: "list", kind: "specs" })).toMatchObject({
			specs: [{ id, requirementCount: 1, retirementPath: specPath }],
		});
		expect(await runOpenSpec(specDir, { action: "show", kind: "spec", id })).toMatchObject({
			markdown,
			requirements: [{ name: "Save settings", scenarios: [expect.objectContaining({ name: "Closing" })] }],
		});
		expect(await runOpenSpec(specDir, { action: "show", kind: "spec", id, overview: true })).toMatchObject({
			requirements: [{ name: "Save settings", scenarios: [] }],
		});
		expect(await runOpenSpec(specDir, { action: "validate", kind: "spec", strict: true })).toMatchObject({
			items: [{ id, valid: true }],
		});
		expect(await runOpenSpec(specDir, { action: "validate", kind: "all" })).toMatchObject({
			items: [
				{
					id: "missing-deltas",
					type: "change",
					valid: false,
					issues: expect.arrayContaining([expect.objectContaining({ level: "ERROR" })]),
				},
				{ id, valid: true },
			],
		});
		expect(await runOpenSpec(specDir, { action: "validate", kind: "spec", id: "../outside" })).toMatchObject({
			error: { code: "invalid_item" },
		});

		const change = "missing-deltas";
		const changeDir = path.join(project, "openspec", "changes", change);
		const proposal =
			"# Save settings\n\n## Why\n\nRemember prior choices.\n\n## What Changes\n\nAdd saved preferences.\n";
		await fs.writeFile(path.join(changeDir, "proposal.md"), proposal);
		const deltaDir = path.join(changeDir, "specs", "preferences");
		await fs.mkdir(deltaDir, { recursive: true });
		await fs.writeFile(path.join(deltaDir, "spec.md"), markdown.replace("## Requirements", "## ADDED Requirements"));
		expect(await runOpenSpec(specDir, { action: "show", kind: "change", id: change })).toMatchObject({
			id: change,
			title: "Save settings",
			markdown: proposal,
			deltaCount: 1,
			deltas: [{ spec: "preferences", operation: "ADDED" }],
		});
		expect(await runOpenSpec(specDir, { action: "validate", kind: "change", id: change })).toMatchObject({
			items: [{ id: change, valid: true }],
		});
	});
});

test("checks concrete artifact paths against the schema and refuses escaped realpaths", async () => {
	await withFixture(async fixture => {
		const project = path.join(fixture, "project");
		const outside = path.join(fixture, "outside-change");
		await fs.mkdir(project);
		await fs.mkdir(outside);
		await fs.writeFile(path.join(outside, "spec.md"), "outside\n");
		await runOpenSpec(project, { action: "init" });
		const change = "test-paths";
		await runOpenSpec(project, { action: "new_change", change });
		const changeDir = path.join(project, "openspec", "changes", change);
		const request = { action: "artifact_path", change, artifact: "specs" } as const;
		const relative = "specs/platform/session/spec.md";
		const specPath = path.join(changeDir, relative);
		expect(await runOpenSpec(project, { ...request, path: relative })).toEqual({ path: specPath, exists: false });
		await fs.mkdir(path.dirname(specPath), { recursive: true });
		await fs.writeFile(specPath, "spec\n");
		expect(await runOpenSpec(project, { ...request, path: relative })).toEqual({ path: specPath, exists: true });

		await fs.symlink(
			outside,
			path.join(changeDir, "specs", "linked"),
			process.platform === "win32" ? "junction" : "dir",
		);
		for (const escaped of [
			"specs/linked/spec.md",
			"specs/linked/missing/spec.md",
			"specs/../../spec.md",
			"specs/**/*.md",
			"proposal.md",
			specPath,
		]) {
			expect(await runOpenSpec(project, { ...request, path: escaped })).toHaveProperty("error");
		}
		if (process.platform !== "win32") {
			await fs.symlink(path.join(outside, "spec.md"), path.join(changeDir, "specs", "outside-link.md"));
			expect(await runOpenSpec(project, { ...request, path: "specs/outside-link.md" })).toHaveProperty("error");
		}
		expect(await runOpenSpec(project, { ...request, change: "../outside-change", path: relative })).toHaveProperty(
			"error",
		);
	});
});
