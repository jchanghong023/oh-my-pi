import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const relativeTarget = "docs/areq/draft_A/requirements.md";
const requirementsRefusal =
	"Requirements mode: only creating or updating the project's docs/areq/<ir-id>/requirements.md files is allowed.";
const solutionRefusal = "Solution mode: only creating or updating";
const before = "Previous export draft.\n";
const after = "Updated export draft.\n";
const patchEnvelope = (...rows: string[]) => ["*** Begin Patch", ...rows, "*** End Patch"].join("\n");
const updateFile = ([file, oldLine, newLine]: [string, string, string]) => [
	`*** Update File: ${file}`,
	"@@",
	`-${oldLine}`,
	`+${newLine}`,
];
const patch = (...updates: [string, string, string][]) => patchEnvelope(...updates.flatMap(updateFile));

it("uses the Git root for native requirements writes and rejects other roots", async () => {
	await using kit = new LeanSessionKit("@omp-requirements-bounds-");
	const repo = kit.dir.join("repo");
	const cwd = path.join(repo, "subproject");
	const shared = kit.dir.join("shared");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(shared);
	await Bun.$`git init -q`.cwd(repo).quiet();
	const session = await kit.start({
		cwd,
		additionalDirectories: [shared],
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
		toolNames: ["read", "write", "edit"],
	});
	const ordinary = session.getEnabledToolNames();
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;

	await expect(
		edit.execute("deny-root-file", { input: patchEnvelope("*** Add File: ../docs/areq", "+not a directory") }),
	).rejects.toThrow(requirementsRefusal);
	await expect(fs.access(path.join(repo, "docs"))).rejects.toHaveProperty("code", "ENOENT");

	const draft = path.join(repo, relativeTarget);
	const draftFromCwd = `../${relativeTarget}`;
	await write.execute("create", { path: draftFromCwd, content: before });
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	const realCwd = await fs.realpath(cwd);
	const draftViaParent = `${realCwd}${path.sep}..${path.sep}${relativeTarget}`;
	await write.execute("replace-absolute-parent", { path: draftViaParent, content: after });
	expect(await fs.readFile(draft, "utf8")).toBe(after);

	const openspec = path.join(repo, "openspec");
	const sibling = path.join(repo, "docs", "areq-backup");
	await fs.mkdir(openspec);
	await fs.mkdir(sibling);
	const outside = path.join(openspec, "requirements.md");
	await fs.writeFile(outside, before);
	const link = path.join(repo, "docs", "areq", "alias");
	const parentLink = path.join(realCwd, "linked");
	const linkType = process.platform === "win32" ? "junction" : "dir";
	await fs.symlink(openspec, link, linkType);
	await fs.symlink(shared, parentLink, linkType);
	for (const requested of [
		`${parentLink}/../../${relativeTarget}`,
		`${realCwd}/missing/../../${relativeTarget}`,
		`${realCwd}/../openspec/IR-1/requirements.md`,
	]) {
		await expect(write.execute("deny-absolute-parent", { path: requested, content: before })).rejects.toThrow(
			requirementsRefusal,
		);
	}
	const otherDir = path.join(openspec, "nested");
	await fs.mkdir(otherDir);
	await fs.symlink(otherDir, path.join(path.dirname(draft), "linked"), linkType);
	const ambiguous = "../docs/areq/draft_A/linked/../requirements.md";
	await expect(write.execute("deny-linked-parent-write", { path: ambiguous, content: before })).rejects.toThrow(
		requirementsRefusal,
	);
	if (process.platform !== "win32") {
		await expect(
			edit.execute("deny-linked-parent-edit", { input: patch([ambiguous, after.trim(), before.trim()]) }),
		).rejects.toThrow(requirementsRefusal);
		expect(await fs.readFile(outside, "utf8")).toBe(before);
	}
	expect(await fs.readFile(draft, "utf8")).toBe(after);
	await expect(fs.access(path.join(openspec, "IR-1"))).rejects.toHaveProperty("code", "ENOENT");
	const unreachable = [
		path.join(cwd, relativeTarget),
		path.join(openspec, "new", "proposal.md"),
		path.join(sibling, "draft_A", "requirements.md"),
		path.join(shared, relativeTarget),
		path.join(link, "escaped", "proposal.md"),
	];
	for (const [index, rejected] of unreachable.entries()) {
		await expect(write.execute(`deny-write-${index}`, { path: rejected, content: before })).rejects.toThrow(
			requirementsRefusal,
		);
		await expect(fs.access(path.dirname(rejected))).rejects.toHaveProperty("code", "ENOENT");
	}

	const updateDraft: [string, string, string] = [draftFromCwd, after.trim(), before.trim()];
	const updateOutside: [string, string, string] = ["../openspec/requirements.md", before.trim(), after.trim()];

	for (const [id, invalid] of [
		["old-path", "requirements/exports/requirement.md"],
		["wrong-basename", "docs/areq/other/requirement.md"],
		["missing-id", "docs/areq/requirements.md"],
		["nested", "docs/areq/other/nested/requirements.md"],
	]) {
		const requested = `../${invalid}`;
		await expect(write.execute(`deny-write-${id}`, { path: requested, content: before })).rejects.toThrow(
			requirementsRefusal,
		);
		await expect(
			edit.execute(`deny-mixed-${id}`, {
				input: patchEnvelope(...updateFile(updateDraft), `*** Add File: ${requested}`, `+${before.trim()}`),
			}),
		).rejects.toThrow(requirementsRefusal);
		expect(await fs.readFile(draft, "utf8")).toBe(after);
		await expect(fs.access(path.join(repo, invalid))).rejects.toHaveProperty("code", "ENOENT");
	}
	await expect(fs.access(path.join(repo, "requirements"))).rejects.toHaveProperty("code", "ENOENT");
	await expect(fs.access(path.join(repo, "docs", "areq", "other"))).rejects.toHaveProperty("code", "ENOENT");

	await expect(
		edit.execute("deny-edit-link", {
			input: patch(["../docs/areq/alias/requirements.md", before.trim(), after.trim()]),
		}),
	).rejects.toThrow(requirementsRefusal);
	expect(await fs.readFile(outside, "utf8")).toBe(before);
	const mixed = patch(updateDraft, updateOutside);
	await expect(edit.execute("deny-mixed-edit", { input: mixed })).rejects.toThrow(requirementsRefusal);
	expect(await fs.readFile(draft, "utf8")).toBe(after);
	expect(await fs.readFile(outside, "utf8")).toBe(before);

	for (const [id, section] of [
		["delete", [`*** Delete File: ${draftFromCwd}`]],
		["rename", [`*** Update File: ${draftFromCwd}`, "*** Move to: ../docs/areq/renamed/requirements.md"]],
	] as const) {
		await expect(edit.execute(`deny-${id}`, { input: patchEnvelope(...section) })).rejects.toThrow(
			requirementsRefusal,
		);
		expect(await fs.readFile(draft, "utf8")).toBe(after);
	}
	await expect(fs.access(path.join(repo, "docs", "areq", "renamed"))).rejects.toHaveProperty("code", "ENOENT");

	const withUri = await edit.execute("deny-mixed-uri", {
		input: patchEnvelope(...updateFile(updateDraft), "*** Add File: local://draft.md", "+not an artifact"),
	});
	expect(withUri.isError).toBe(true);
	expect(withUri.content[0]).toMatchObject({ text: expect.stringContaining(requirementsRefusal) });
	expect(await fs.readFile(draft, "utf8")).toBe(after);

	const allowed = await edit.execute("edit-draft", { input: patch([draftFromCwd, after.trim(), "Revised wording."]) });
	expect(allowed.isError).not.toBe(true);
	expect(allowed.details).toMatchObject({ diff: expect.stringContaining("Revised wording.") });
	expect(await fs.readFile(draft, "utf8")).toBe("Revised wording.\n");

	await session.deactivateVibeTools(ordinary);
	session.setVibeModeState(undefined);
	session.setPlanModeState({ enabled: true, planFilePath: "local://plan.md" });
	await expect(write.execute("plan-denies-draft", { path: draft, content: after })).rejects.toThrow(
		"working tree is read-only",
	);
	expect(
		(await edit.execute("plan-denies-edit", { input: patch([draftFromCwd, "Revised wording.", after.trim()]) }))
			.isError,
	).toBe(true);
	expect(await fs.readFile(draft, "utf8")).toBe("Revised wording.\n");
	session.setPlanModeState(undefined);

	await write.execute("write-after-exit", { path: draft, content: after });
	expect((await edit.execute("mixed-after-exit", { input: mixed })).isError).not.toBe(true);
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	expect(await fs.readFile(outside, "utf8")).toBe(after);
});

it.skipIf(process.platform === "win32")(
	"creates and updates a requirements file whose IR resembles an archive selector",
	async () => {
		await using kit = new LeanSessionKit("@omp-requirements-archive-name-");
		const session = await kit.start({ hasUI: false, settings: Settings.isolated({ "tools.approvalMode": "yolo" }) });
		session.setVibeModeState({ enabled: true, workModeId: "requirements" });
		await session.activateVibeTools(["read"], "requirements");
		const write = session.getToolByName("write")!;
		const draft = "docs/areq/draft.zip:review/requirements.md";
		await write.execute("create-archive-looking-draft", { path: draft, content: before });
		expect(await fs.readFile(kit.dir.join(draft), "utf8")).toBe(before);
		await write.execute("update-archive-looking-draft", { path: draft, content: after });
		expect(await fs.readFile(kit.dir.join(draft), "utf8")).toBe(after);
		await expect(fs.access(kit.dir.join("docs/areq/draft.zip"))).rejects.toHaveProperty("code", "ENOENT");
	},
);

it.skipIf(process.platform === "win32")(
	"refuses to save a requirements draft into an archive member address",
	async () => {
		await using kit = new LeanSessionKit("@omp-requirements-archive-member-");
		const archive = kit.dir.join("docs/areq/draft.zip");
		const member = "review/requirements.md";
		const draft = `docs/areq/draft.zip:${member}`;
		await fs.mkdir(path.dirname(archive), { recursive: true });
		await writeArchive(archive, "zip", [[member, before]]);
		const session = await kit.start({ hasUI: false, settings: Settings.isolated({ "tools.approvalMode": "yolo" }) });
		session.setVibeModeState({ enabled: true, workModeId: "requirements" });
		await session.activateVibeTools(["read"], "requirements");
		const write = session.getToolByName("write")!;
		const read = session.getToolByName("read")!;

		expect((await read.execute("read-archive-draft", { path: draft })).content[0]).toMatchObject({
			text: expect.stringContaining(before.trim()),
		});
		await expect(write.execute("refuse-archive-draft", { path: draft, content: after })).rejects.toThrow(
			"archive members cannot be written",
		);
		await expect(fs.access(kit.dir.join("docs/areq/draft.zip:review"))).rejects.toHaveProperty("code", "ENOENT");
		expect((await read.execute("read-unchanged-archive-draft", { path: draft })).content[0]).toMatchObject({
			text: expect.stringContaining(before.trim()),
		});
	},
);

it("keeps a requirements save from being redirected to another IR", async () => {
	await using kit = new LeanSessionKit("@omp-requirements-other-ir-");
	const requested = "docs/areq/IR-A/requirements.md";
	const other = kit.dir.join("docs/areq/IR-B");
	const otherDraft = path.join(other, "requirements.md");
	await fs.mkdir(other, { recursive: true });
	await fs.writeFile(otherDraft, before);
	await fs.symlink(other, kit.dir.join("docs/areq/IR-A"), process.platform === "win32" ? "junction" : "dir");
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
	});
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;

	await expect(write.execute("refuse-redirected-save", { path: requested, content: after })).rejects.toThrow(
		"resolves to a different IR directory",
	);
	expect(await fs.readFile(otherDraft, "utf8")).toBe(before);
	await expect(
		edit.execute("refuse-redirected-edit", { input: patch([requested, before.trim(), after.trim()]) }),
	).rejects.toThrow(requirementsRefusal);
	expect(await fs.readFile(otherDraft, "utf8")).toBe(before);
});

it.each(["apply_patch", "magic"] as const)(
	"refuses hard-linked documents before a %s edit batch is written",
	async mode => {
		await using kit = new LeanSessionKit("@omp-requirements-hardlink-");
		const otherDraft = "docs/areq/IR-B/requirements.md";
		const outside = kit.dir.join("unrelated.md");
		await fs.mkdir(path.dirname(kit.dir.join(relativeTarget)), { recursive: true });
		await fs.mkdir(path.dirname(kit.dir.join(otherDraft)), { recursive: true });
		await fs.writeFile(outside, before);
		await fs.link(outside, kit.dir.join(relativeTarget));
		await fs.writeFile(kit.dir.join(otherDraft), before);
		const session = await kit.start({
			hasUI: false,
			settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": mode }),
		});
		session.setVibeModeState({ enabled: true, workModeId: "requirements" });
		await session.activateVibeTools(["read"], "requirements");
		const write = session.getToolByName("write")!;
		const edit = session.getToolByName("edit")!;

		if (mode === "apply_patch") {
			await expect(write.execute("refuse-shared-save", { path: relativeTarget, content: after })).rejects.toThrow(
				"hard links",
			);
			expect(await fs.readFile(outside, "utf8")).toBe(before);
		}
		const input =
			mode === "apply_patch"
				? patch([otherDraft, before.trim(), after.trim()], [relativeTarget, before.trim(), after.trim()])
				: `# ${otherDraft}\n- Replace the draft.\n# ${relativeTarget}\n- Replace the draft.`;
		await expect(edit.execute("refuse-shared-edit-batch", { input })).rejects.toThrow(
			mode === "apply_patch" ? requirementsRefusal : "hard links",
		);
		expect(await fs.readFile(kit.dir.join(otherDraft), "utf8")).toBe(before);
		expect(await fs.readFile(outside, "utf8")).toBe(before);
	},
);

it("rejects requirements creation through redirected docs even when areq does not exist", async () => {
	await using kit = new LeanSessionKit("@omp-linked-requirements-");
	const cwd = kit.dir.join("project");
	const outside = kit.dir.join("outside");
	await fs.mkdir(cwd);
	await fs.mkdir(outside);
	await fs.symlink(outside, path.join(cwd, "docs"), process.platform === "win32" ? "junction" : "dir");
	const session = await kit.start({
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
		toolNames: ["read", "write", "edit"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;
	const redirectedRoot = path.join(outside, "areq");

	await expect(write.execute("deny-linked-write", { path: relativeTarget, content: before })).rejects.toThrow(
		requirementsRefusal,
	);
	await expect(fs.access(redirectedRoot)).rejects.toHaveProperty("code", "ENOENT");
	await expect(
		edit.execute("deny-linked-edit", {
			input: patchEnvelope(`*** Add File: ${relativeTarget}`, `+${before.trim()}`),
		}),
	).rejects.toThrow(requirementsRefusal);
	await expect(fs.access(redirectedRoot)).rejects.toHaveProperty("code", "ENOENT");
});

it("keeps Solution writes inside the project when docs/areq is redirected", async () => {
	await using kit = new LeanSessionKit("@omp-linked-solution-root-");
	const cwd = kit.dir.join("project");
	const docs = path.join(cwd, "docs");
	const outside = kit.dir.join("outside", "areq");
	const dependencies = "docs/areq/IR-1/sr-dependencies.json";
	const redirectedFile = path.join(outside, "IR-1", "sr-dependencies.json");
	await fs.mkdir(docs, { recursive: true });
	await Bun.$`git init -q`.cwd(cwd).quiet();
	await fs.mkdir(path.dirname(redirectedFile), { recursive: true });
	await fs.writeFile(redirectedFile, before);
	await fs.symlink(outside, path.join(docs, "areq"), process.platform === "win32" ? "junction" : "dir");

	const session = await kit.start({
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
		toolNames: ["read", "write", "edit"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "solution" });
	await session.activateVibeTools(["read"], "solution");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;

	await expect(write.execute("deny-redirected-write", { path: dependencies, content: after })).rejects.toThrow(
		solutionRefusal,
	);
	await expect(
		edit.execute("deny-redirected-edit", { input: patch([dependencies, before.trim(), after.trim()]) }),
	).rejects.toThrow(solutionRefusal);
	expect(await fs.readFile(redirectedFile, "utf8")).toBe(before);
});

it("checks where native shortened paths recover before applying a requirements patch", async () => {
	await using kit = new LeanSessionKit("@omp-recovered-requirements-");
	const draft = kit.dir.join(relativeTarget);
	const outside = kit.dir.join("openspec", "proposal.md");
	await fs.mkdir(path.dirname(draft), { recursive: true });
	await fs.mkdir(path.dirname(outside), { recursive: true });
	await fs.writeFile(draft, before);
	await fs.writeFile(outside, before);
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
		toolNames: ["read", "edit"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const edit = session.getToolByName("edit")!;
	const shortened: [string, string, string] = ["draft_A/requirements.md", before.trim(), after.trim()];

	await expect(
		edit.execute("deny-recovered-outside", {
			input: patch(shortened, ["proposal.md", before.trim(), after.trim()]),
		}),
	).rejects.toThrow(requirementsRefusal);
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	expect(await fs.readFile(outside, "utf8")).toBe(before);

	const allowed = await edit.execute("allow-recovered-draft", { input: patch(shortened) });
	expect(allowed.details).toMatchObject({ diff: expect.stringContaining(after.trim()) });
	expect(await fs.readFile(draft, "utf8")).toBe(after);
});

it("requires approval for a recovered restricted target before writing any patch section", async () => {
	await using kit = new LeanSessionKit("@omp-restricted-recovery-");
	const first = "docs/areq/open/requirements.md";
	for (const file of [first, relativeTarget]) {
		await fs.mkdir(path.dirname(kit.dir.join(file)), { recursive: true });
		await fs.writeFile(kit.dir.join(file), before);
	}
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [path.dirname(relativeTarget)],
			"edit.mode": "apply_patch",
		}),
	});
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const edit = session.getToolByName("edit")!;
	const input = patch([first, before.trim(), after.trim()], ["draft_A/requirements.md", before.trim(), after.trim()]);
	await expect(edit.execute("deny-recovered", { input })).rejects.toThrow("Restricted folder:");
	for (const file of [first, relativeTarget]) expect(await fs.readFile(kit.dir.join(file), "utf8")).toBe(before);
	await edit.execute("allow-unrestricted", { input: patch(["open/requirements.md", before.trim(), after.trim()]) });
	expect(await fs.readFile(kit.dir.join(first), "utf8")).toBe(after);
});

it("keeps native restricted-folder protection for relative and absolute requirements paths", async () => {
	await using kit = new LeanSessionKit("@omp-restricted-requirements-");
	const cwd = kit.dir.path();
	const target = path.join(cwd, relativeTarget);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.writeFile(target, before);
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [path.dirname(relativeTarget)],
		}),
	});
	session.setVibeModeState({ enabled: true, workModeId: "requirements" });
	await session.activateVibeTools(["read"], "requirements");
	const write = session.getToolByName("write")!;

	for (const [id, requested] of [
		["relative", relativeTarget],
		["absolute", target],
	] as const) {
		await expect(write.execute(id, { path: requested, content: after })).rejects.toThrow("Restricted folder:");
		expect(await fs.readFile(target, "utf8")).toBe(before);
	}
});

it("rejects linked solution IR, SR and document substitutions within the allowed layout", async () => {
	await using kit = new LeanSessionKit("@omp-linked-solution-identity-");
	const ir = "docs/areq/IR-A";
	const sr = `${ir}/SR-001`;
	const first = `${sr}/tasks.md`;
	const dependencies = `${ir}/sr-dependencies.json`;
	const proposal = `${sr}/proposal.md`;
	await fs.mkdir(kit.dir.join(sr), { recursive: true });
	for (const file of [first, dependencies, proposal]) await fs.writeFile(kit.dir.join(file), before);
	const linkType = process.platform === "win32" ? "junction" : "dir";
	await fs.symlink(kit.dir.join(ir), kit.dir.join("docs/areq/IR-B"), linkType);
	await fs.symlink(kit.dir.join(sr), kit.dir.join(`${ir}/SR-002`), linkType);
	const redirects = ["docs/areq/IR-B/sr-dependencies.json", `${ir}/SR-002/proposal.md`];
	if (process.platform !== "win32") {
		await fs.symlink(kit.dir.join(proposal), kit.dir.join(`${sr}/design.md`));
		redirects.push(`${sr}/design.md`);
	}
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
	});
	session.setVibeModeState({ enabled: true, workModeId: "solution" });
	await session.activateVibeTools(["read"], "solution");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;
	for (const requested of redirects) {
		await expect(write.execute(`write-${requested}`, { path: requested, content: after })).rejects.toThrow(
			solutionRefusal,
		);
		const input = patch([first, before.trim(), after.trim()], [requested, before.trim(), after.trim()]);
		await expect(edit.execute(`edit-${requested}`, { input })).rejects.toThrow(solutionRefusal);
		for (const file of [first, dependencies, proposal])
			expect(await fs.readFile(kit.dir.join(file), "utf8")).toBe(before);
	}
});

it("restricts native solution writes and whole edit batches to solution paths under the Git root", async () => {
	await using kit = new LeanSessionKit("@omp-solution-bounds-");
	const repo = kit.dir.join("repo");
	const cwd = path.join(repo, "subproject");
	const otherRepo = kit.dir.join("other-repo");
	const ir = "docs/areq/draft_A";
	const proposal = `${ir}/first release/proposal.md`;
	const dependencies = `${ir}/sr-dependencies.json`;
	const draft = path.join(repo, relativeTarget);
	const outside = path.join(repo, "openspec", "escaped");
	const recoveredOutside = path.join(outside, "test-plan.md");
	const sameNameElsewhere = path.join(otherRepo, proposal);
	const secondDependencies = "docs/areq/follow-up/sr-dependencies.json";
	await fs.mkdir(cwd, { recursive: true });
	await Bun.$`git init -q`.cwd(repo).quiet();
	for (const file of [draft, recoveredOutside, sameNameElsewhere]) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, before);
	}
	await fs.symlink(outside, path.join(repo, ir, "linked-sr"), process.platform === "win32" ? "junction" : "dir");
	const session = await kit.start({
		cwd,
		additionalDirectories: [otherRepo],
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "apply_patch" }),
		toolNames: ["read", "write", "edit"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "solution" });
	await session.activateVibeTools(["read"], "solution");
	const write = session.getToolByName("write")!;
	const edit = session.getToolByName("edit")!;

	await write.execute("create-dependencies", { path: `../${dependencies}`, content: "{}\n" });
	await write.execute("create-proposal", { path: `../${proposal}`, content: before });
	const extraDocuments = ["design", "tasks", "test-plan", "spec"].map(name => `${ir}/first release/${name}.md`);
	const validBatch = await edit.execute("save-sr-documents", {
		input: patchEnvelope(
			...updateFile([`../${dependencies}`, "{}", '{"first release":[]}']),
			...updateFile([`../${proposal}`, before.trim(), after.trim()]),
			`*** Add File: ../${secondDependencies}`,
			"+{}",
			...extraDocuments.flatMap(file => [`*** Add File: ../${file}`, `+${before.trim()}`]),
		),
	});
	expect(validBatch.details).toMatchObject({ diff: expect.stringContaining(after.trim()) });
	expect(await fs.readFile(path.join(repo, dependencies), "utf8")).toBe('{"first release":[]}\n');
	expect(await fs.readFile(path.join(repo, secondDependencies), "utf8")).toBe("{}\n");
	for (const file of extraDocuments) expect(await fs.readFile(path.join(repo, file), "utf8")).toBe(before);

	for (const file of [
		relativeTarget,
		"docs/areq/sr-dependencies.json",
		`${ir}/spec.md`,
		`${ir}/too/deep/design.md`,
		`${ir}/first release/notes.md`,
		`${ir}/first release/sr-dependencies.json`,
		`${ir}/linked-sr/spec.md`,
	]) {
		await expect(write.execute(`deny-${file}`, { path: `../${file}`, content: after })).rejects.toThrow(
			solutionRefusal,
		);
		if (file !== relativeTarget) {
			await expect(fs.access(path.join(repo, file))).rejects.toHaveProperty("code", "ENOENT");
		}
	}
	await expect(write.execute("deny-other-workspace", { path: sameNameElsewhere, content: after })).rejects.toThrow(
		solutionRefusal,
	);
	expect(await fs.readFile(sameNameElsewhere, "utf8")).toBe(before);
	await expect(write.execute("deny-url", { path: "local://proposal.md", content: after })).rejects.toThrow(
		solutionRefusal,
	);
	const updateProposal: [string, string, string] = [`../${proposal}`, after.trim(), before.trim()];
	for (const section of [
		updateFile([`../${relativeTarget}`, before.trim(), after.trim()]),
		updateFile([`../${ir}/linked-sr/test-plan.md`, before.trim(), after.trim()]),
		[`*** Add File: ../${ir}/spec.md`, `+${before.trim()}`],
		[`*** Add File: ../${ir}/too/deep/design.md`, `+${before.trim()}`],
		[`*** Delete File: ../${dependencies}`],
		[`*** Update File: ../${dependencies}`, `*** Move to: ../${ir}/second release/spec.md`],
	]) {
		await expect(
			edit.execute("deny-batch", { input: patchEnvelope(...updateFile(updateProposal), ...section) }),
		).rejects.toThrow(solutionRefusal);
	}
	const mixedUri = await edit.execute("deny-mixed-uri", {
		input: patchEnvelope(...updateFile(updateProposal), "*** Add File: local://proposal.md", "+not an artifact"),
	});
	expect(mixedUri.isError).toBe(true);
	expect(mixedUri.content[0]).toMatchObject({ text: expect.stringContaining(solutionRefusal) });
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	expect(await fs.readFile(recoveredOutside, "utf8")).toBe(before);
	expect(await fs.readFile(path.join(repo, proposal), "utf8")).toBe(after);
	await expect(fs.access(path.join(repo, ir, "too"))).rejects.toHaveProperty("code", "ENOENT");
	await expect(fs.access(path.join(repo, ir, "second release"))).rejects.toHaveProperty("code", "ENOENT");

	session.sessionManager.setCwdWithoutRelocation(repo);
	await expect(
		edit.execute("deny-recovered-outside", {
			input: patch([proposal, after.trim(), before.trim()], ["escaped/test-plan.md", before.trim(), after.trim()]),
		}),
	).rejects.toThrow(solutionRefusal);
	expect(await fs.readFile(recoveredOutside, "utf8")).toBe(before);
	expect(await fs.readFile(path.join(repo, proposal), "utf8")).toBe(after);
});

it("accepts only ASCII case variants of fixed solution filenames on Windows", async () => {
	await using kit = new LeanSessionKit("@omp-solution-case-");
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
		toolNames: ["read", "write"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "solution" });
	await session.activateVibeTools(["read"], "solution");
	const write = session.getToolByName("write")!;
	const dir = "docs/areq/IR-1/SR-001";
	const disallowed = `${dir}/tas\u212As.md`;
	await expect(write.execute("reject-non-ascii-case", { path: disallowed, content: before })).rejects.toThrow(
		solutionRefusal,
	);
	await expect(fs.access(kit.dir.join(dir))).rejects.toHaveProperty("code", "ENOENT");

	const uppercase = `${dir}/TASKS.MD`;
	const args = { path: uppercase, content: before };
	if (process.platform === "win32") {
		await write.execute("allow-ascii-case", args);
		expect(await fs.readFile(kit.dir.join(uppercase), "utf8")).toBe(before);
	} else {
		await expect(write.execute("reject-uppercase", args)).rejects.toThrow(solutionRefusal);
	}
});

it("refuses a mixed Magic edit before editing any solution document", async () => {
	await using kit = new LeanSessionKit("@omp-solution-magic-");
	const proposal = "docs/areq/draft_A/first release/proposal.md";
	const directory = "docs/areq/draft_A/first release/design.md";
	await fs.mkdir(kit.dir.join(directory), { recursive: true });
	await fs.writeFile(kit.dir.join(relativeTarget), before);
	await fs.writeFile(kit.dir.join(proposal), before);
	const session = await kit.start({
		hasUI: false,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "edit.mode": "magic" }),
		toolNames: ["read", "edit"],
	});
	session.setVibeModeState({ enabled: true, workModeId: "solution" });
	await session.activateVibeTools(["read"], "solution");
	const edit = session.getToolByName("edit")!;

	await expect(
		edit.execute("deny-magic-mixed", {
			input: `# ${proposal}\n- Replace the draft.\n# ${relativeTarget}\n- Replace the requirements.`,
		}),
	).rejects.toThrow(solutionRefusal);
	await expect(
		edit.execute("deny-magic-directory", {
			input: `# ${proposal}\n- Replace the draft.\n# ${directory}\n- Replace the design.`,
		}),
	).rejects.toThrow("edit target must be a regular file");
	expect(await fs.readFile(kit.dir.join(proposal), "utf8")).toBe(before);
	expect(await fs.readFile(kit.dir.join(relativeTarget), "utf8")).toBe(before);
});
