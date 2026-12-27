import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import type * as WorkflowResolver from "../../src/spec-driven/bundled-workflows";

const resourceSource = new URL("../../src/spec-driven/", import.meta.url);

test("a fresh bundled workflow resolver repairs a truncated template in a previously published cache", async () => {
	await using temp = await TempDir.create("omp-bundled-workflow-cache-");
	const pkg = temp.join("packages", "coding-agent");
	const source = path.join(pkg, "src", "spec-driven");
	const dist = path.join(pkg, "dist");
	await fs.mkdir(source, { recursive: true });
	await fs.mkdir(dist, { recursive: true });
	await fs.symlink(
		path.resolve(import.meta.dir, "../../../..", "node_modules"),
		temp.join("node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	// An npm source install has the archive but no vendor tree. Two module paths model
	// two launches reading the same cache without resetting the in-process memoization.
	const secondSource = path.join(path.dirname(source), "next-launch");
	for (const directory of [source, secondSource]) {
		await fs.mkdir(directory, { recursive: true });
		for (const file of ["bundled-workflows.ts", "bundled-workflows-archive.ts"]) {
			await fs.copyFile(new URL(file, resourceSource), path.join(directory, file));
		}
	}
	const template = "schemas/fast/templates/tasks.md";
	const original = "## Tasks\n\n- [ ] Verify plain-text export.\n";
	const archive = new Bun.Archive(
		{
			"openspec/LICENSE": "Fixture license\n",
			"openspec/schemas/spec-driven/schema.yaml": "name: spec-driven\n",
			"openspec/skills/openspec-new-change/SKILL.md": "# New change\n",
			[`openspec/${template}`]: original,
		},
		{ compress: "gzip" },
	);
	await Bun.write(path.join(dist, "bundled-workflows.tar.gz"), await archive.bytes());

	const agentDir = temp.join("agent");
	const first: typeof WorkflowResolver = await import(pathToFileURL(path.join(source, "bundled-workflows.ts")).href);
	const initialRoot = await first.getBundledOpenSpecRoot(agentDir);
	const cachedTemplate = path.join(initialRoot, template);
	expect(await fs.readFile(cachedTemplate, "utf8")).toBe(original);
	await fs.truncate(cachedTemplate, 0);

	const second: typeof WorkflowResolver = await import(
		pathToFileURL(path.join(secondSource, "bundled-workflows.ts")).href
	);
	const restoredRoot = await second.getBundledOpenSpecRoot(agentDir);
	expect(await fs.readFile(path.join(restoredRoot, template), "utf8")).toBe(original);
});
