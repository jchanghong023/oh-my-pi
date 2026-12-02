import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBundledOpenSpec } from "../../src/spec-driven/openspec-core";

describe("native OpenSpec archive core", () => {
	const change = "2026-01-02-update-capability";
	const tasks = "- [ ] Incomplete work\n";
	let temp: TempDir;
	let project: string;
	let changesDir: string;
	let archiveDir: string;
	let changeRoot: string;

	function archive(changeName: string, preview = false): Promise<unknown> {
		return runBundledOpenSpec(project, undefined, { action: "archive", change: changeName, preview });
	}

	beforeEach(async () => {
		temp = TempDir.createSync("omp-openspec-archive-");
		project = await fs.realpath(temp.path());
		changesDir = path.join(project, "openspec", "changes");
		archiveDir = path.join(changesDir, "archive");
		changeRoot = path.join(changesDir, change);
		await fs.mkdir(changeRoot, { recursive: true });
		await fs.writeFile(path.join(changeRoot, "tasks.md"), tasks);
	});

	afterEach(() => {
		temp.removeSync();
	});

	it("previews without creating an archive directory and adds a date to undated names", async () => {
		const undated = "update-capability";
		const undatedRoot = path.join(changesDir, undated);
		await fs.rename(changeRoot, undatedRoot);

		const preview = await archive(undated, true);
		expect(preview).toMatchObject({ changed: false, changeRoot: undatedRoot });
		assert.ok(
			preview && typeof preview === "object" && "archivePath" in preview && typeof preview.archivePath === "string",
		);
		expect(path.dirname(preview.archivePath)).toBe(archiveDir);
		expect(path.basename(preview.archivePath)).toMatch(/^\d{4}-\d{2}-\d{2}-update-capability$/);
		expect(await fs.readdir(changesDir)).toEqual([undated]);
		expect(await fs.readFile(path.join(undatedRoot, "tasks.md"), "utf8")).toBe(tasks);
	});

	it("moves the real change without merging delta specs or requiring completed tasks", async () => {
		const capability = "capability";
		const specDir = path.join(project, "openspec", "specs", capability);
		const deltaDir = path.join(changeRoot, "specs", capability);
		await fs.mkdir(specDir, { recursive: true });
		await fs.mkdir(deltaDir, { recursive: true });
		const spec = "# Capability\n\n## Purpose\n\nOriginal purpose.\n\n## Requirements\n";
		const delta =
			"## ADDED Requirements\n\n### Requirement: New behavior\nThe capability SHALL respond.\n\n" +
			"#### Scenario: Response\n- **WHEN** requested\n- **THEN** respond\n";
		const specPath = path.join(specDir, "spec.md");
		await fs.writeFile(specPath, spec);
		await fs.writeFile(path.join(deltaDir, "spec.md"), delta);

		const archivePath = path.join(archiveDir, change);
		expect(await archive(change)).toEqual({
			root: { path: project, source: "nearest" },
			archivePath,
			changeRoot,
			changed: true,
		});
		expect(await fs.readdir(changesDir)).toEqual(["archive"]);
		expect(await fs.readdir(archiveDir)).toEqual([change]);
		expect(await fs.readFile(path.join(archivePath, "tasks.md"), "utf8")).toBe(tasks);
		expect(await fs.readFile(path.join(archivePath, "specs", capability, "spec.md"), "utf8")).toBe(delta);
		expect(await fs.readFile(specPath, "utf8")).toBe(spec);
	});

	it("rejects an empty destination created after preflight without replacing it", async () => {
		const archivePath = path.join(archiveDir, change);
		expect(await archive(change, true)).toMatchObject({ archivePath });
		await fs.mkdir(archivePath, { recursive: true });

		const collision = { error: { code: "archive_target_exists" } };
		expect(await archive(change, true)).toMatchObject(collision);
		expect(await archive(change)).toMatchObject(collision);
		expect(await fs.readdir(archivePath)).toEqual([]);
		expect(await fs.readFile(path.join(changeRoot, "tasks.md"), "utf8")).toBe(tasks);
	});

	it("does not take over an existing archive claim", async () => {
		await fs.mkdir(archiveDir);
		const claimPath = path.join(archiveDir, ".openspec-archive.lock");
		await fs.writeFile(claimPath, "another archive owns this claim");
		const collision = { error: { code: "archive_target_exists" } };

		expect(await archive(change, true)).toMatchObject(collision);
		expect(await archive(change)).toMatchObject(collision);
		expect(await fs.readFile(claimPath, "utf8")).toBe("another archive owns this claim");
		expect(await fs.readFile(path.join(changeRoot, "tasks.md"), "utf8")).toBe(tasks);
	});

	it("refuses an archive directory linked outside the changes directory", async () => {
		const elsewhere = path.join(project, "elsewhere");
		await fs.mkdir(elsewhere);
		await fs.symlink(elsewhere, archiveDir, process.platform === "win32" ? "junction" : "dir");
		const outside = { error: { code: "archive_path_outside_root" } };

		expect(await archive(change, true)).toMatchObject(outside);
		expect(await archive(change)).toMatchObject(outside);
		expect(await fs.readdir(elsewhere)).toEqual([]);
		expect(await fs.readFile(path.join(changeRoot, "tasks.md"), "utf8")).toBe(tasks);
	});
});
