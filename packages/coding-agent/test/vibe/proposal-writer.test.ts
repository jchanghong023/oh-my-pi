import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { createProposalWriter } from "../../src/work-modes/proposal-writer";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { vibeParent } from "../helpers/Ucodingagen20";

let cwd: string;
let manager: AsyncJobManager;

beforeEach(async () => {
	cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-vibe-proposal-")));
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose({ timeoutMs: 100 });
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("Vibe proposal writer", () => {
	it("scaffolds an OpenSpec change and saves only its declared Markdown outputs", async () => {
		const tool = createProposalWriter(vibeParent(manager, { cwd, hasUI: true }));
		const change = "export-notices";
		await fs.mkdir(path.join(cwd, "openspec"));
		await tool.execute("new", { action: "new_change", target: path.join("openspec", "changes", change) });
		const root = path.join(cwd, "openspec", "changes", change);
		const proposal = path.join(root, "proposal.md");
		const specs = path.join(root, "specs", "notices", "spec.md");
		const body = "# Project notices\n\nKeep the existing delivery view.\n";
		await tool.execute("proposal", { action: "write", change, artifact: "proposal", target: proposal, body });
		await tool.execute("specs", { action: "write", change, artifact: "specs", target: specs, body });
		expect(await fs.readFile(proposal, "utf8")).toBe(body);
		expect(await fs.readFile(specs, "utf8")).toBe(body);

		const outside = [
			path.join(root, "notes.md"),
			path.join(cwd, "openspec", "specs", "notices", "spec.md"),
			path.join(cwd, "openspec", "changes", "other", "specs", "notices", "spec.md"),
		];
		for (const target of outside) {
			await expect(
				tool.execute("reject", { action: "write", change, artifact: "specs", target, body }),
			).rejects.toThrow("not an output");
			expect(await Bun.file(target).exists()).toBe(false);
		}
	});

	it("writes a non-Markdown output declared by the project schema", async () => {
		const tool = createProposalWriter(vibeParent(manager, { cwd }));
		const schemaDir = path.join(cwd, "openspec", "schemas", "plain-text");
		await Bun.write(
			path.join(schemaDir, "schema.yaml"),
			[
				"name: plain-text",
				"version: 1",
				"artifacts:",
				"  - id: plan",
				"    generates: plan.txt",
				"    description: Plan",
				"    template: plan.txt",
			].join("\n"),
		);
		await Bun.write(path.join(schemaDir, "templates", "plan.txt"), "Plan\n");
		const change = "export-notices";
		const changeDir = path.join(cwd, "openspec", "changes", change);
		await tool.execute("new", { action: "new_change", target: changeDir, schema: "plain-text" });
		const target = path.join(changeDir, "plan.txt");
		const body = "Show export notices to operators.\n";

		await tool.execute("save", { action: "write", change, artifact: "plan", target, body });
		expect(await Bun.file(target).text()).toBe(body);
	});

	it("blocks artifact writes and scaffolding at restricted destinations from a nested working directory", async () => {
		await using kit = new LeanSessionKit("@omp-restricted-proposal-");
		const outer = kit.dir.path();
		const project = path.join(outer, "nested-project");
		const launch = path.join(project, "src");
		await fs.mkdir(path.join(outer, "openspec"));
		await fs.mkdir(path.join(project, "openspec"), { recursive: true });
		await fs.mkdir(launch);
		const changes = path.join(project, "openspec", "changes");
		const blockedChange = path.join(changes, "blocked-change");
		const change = "export-notices";
		const restricted = path.join(changes, change, "specs", "notices");
		const target = path.join(restricted, "spec.md");
		const session = await kit.start({
			cwd: launch,
			hasUI: false,
			settings: Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [blockedChange, restricted],
			}),
		});
		await session.activateVibeTools([], "proposal");
		const tool = session.getToolByName("openspec_plan")!;

		await expect(
			tool.execute("blocked-scaffold", { action: "new_change", target: path.relative(launch, blockedChange) }),
		).rejects.toThrow("Restricted folder:");
		await expect(fs.stat(blockedChange)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(
			tool.execute("wrong-root", { action: "new_change", target: path.join(outer, "openspec", "changes", change) }),
		).rejects.toThrow("must be directly under");
		expect(await Bun.file(path.join(changes, change, ".openspec.yaml")).exists()).toBe(false);
		await tool.execute("allowed-scaffold", { action: "new_change", target: path.join(changes, change) });
		expect(await Bun.file(path.join(changes, change, ".openspec.yaml")).exists()).toBe(true);
		const artifact = "specs";
		const body = "# Project notices\n";
		const instructions = await tool.execute("instructions", { action: "instructions", change, artifact });
		expect(instructions.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("resolvedOutputPath"),
		});
		for (const [id, requested] of [
			["relative", path.relative(launch, target)],
			["absolute", target],
		] as const) {
			await expect(tool.execute(id, { action: "write", change, artifact, target: requested, body })).rejects.toThrow(
				"Restricted folder:",
			);
		}
		await expect(fs.stat(restricted)).rejects.toMatchObject({ code: "ENOENT" });
	}, 15_000);

	it("does not bootstrap OpenSpec or write to an uninitialized project", async () => {
		const tool = createProposalWriter(vibeParent(manager, { cwd }));
		const change = "export-notices";
		await expect(
			tool.execute("new", { action: "new_change", target: path.join("openspec", "changes", change) }),
		).rejects.toThrow("no_openspec_root");
		await expect(
			tool.execute("write", {
				action: "write",
				change,
				artifact: "proposal",
				target: `openspec/changes/${change}/proposal.md`,
				body: "# Project notices\n",
			}),
		).rejects.toThrow("no_openspec_root");
		expect(await fs.readdir(cwd)).toEqual([]);
	});
});
