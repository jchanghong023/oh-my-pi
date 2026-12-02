import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const relativeTarget = "requirements/exports/requirement.md";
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
		edit.execute("deny-root-file", { input: patchEnvelope("*** Add File: ../requirements", "+not a directory") }),
	).rejects.toThrow(/Requirements mode:.*requirements\//);
	await expect(fs.access(path.join(repo, "requirements"))).rejects.toHaveProperty("code", "ENOENT");

	const draft = path.join(repo, relativeTarget);
	const draftFromCwd = `../${relativeTarget}`;
	await write.execute("create", { path: draftFromCwd, content: before });
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	await write.execute("replace-absolute", { path: draft, content: after });
	expect(await fs.readFile(draft, "utf8")).toBe(after);

	const openspec = path.join(repo, "openspec");
	const sibling = path.join(repo, "requirements-backup");
	await fs.mkdir(openspec);
	await fs.mkdir(sibling);
	const outside = path.join(openspec, "proposal.md");
	await fs.writeFile(outside, before);
	const link = path.join(repo, "requirements", "alias");
	await fs.symlink(openspec, link, process.platform === "win32" ? "junction" : "dir");
	const unreachable = [
		path.join(cwd, relativeTarget),
		path.join(openspec, "new", "proposal.md"),
		path.join(sibling, "exports", "requirement.md"),
		path.join(shared, relativeTarget),
		path.join(link, "escaped", "proposal.md"),
	];
	for (const [index, rejected] of unreachable.entries()) {
		await expect(write.execute(`deny-write-${index}`, { path: rejected, content: before })).rejects.toThrow(
			/Requirements mode:.*requirements\//,
		);
		await expect(fs.access(path.dirname(rejected))).rejects.toHaveProperty("code", "ENOENT");
	}

	const updateDraft: [string, string, string] = [draftFromCwd, after.trim(), before.trim()];
	const updateOutside: [string, string, string] = ["../openspec/proposal.md", before.trim(), after.trim()];

	await expect(
		edit.execute("deny-edit-link", {
			input: patch(["../requirements/alias/proposal.md", before.trim(), after.trim()]),
		}),
	).rejects.toThrow(/Requirements mode:.*requirements\//);
	expect(await fs.readFile(outside, "utf8")).toBe(before);
	const mixed = patch(updateDraft, updateOutside);
	await expect(edit.execute("deny-mixed-edit", { input: mixed })).rejects.toThrow(
		/Requirements mode:.*requirements\//,
	);
	expect(await fs.readFile(draft, "utf8")).toBe(after);
	expect(await fs.readFile(outside, "utf8")).toBe(before);

	for (const [id, section] of [
		["delete", [`*** Delete File: ${draftFromCwd}`]],
		["rename", [`*** Update File: ${draftFromCwd}`, "*** Move to: ../requirements/renamed.md"]],
		["invalid-child", [`*** Add File: ${draftFromCwd}/child.md`, "+not a directory"]],
	] as const) {
		await expect(edit.execute(`deny-${id}`, { input: patchEnvelope(...section) })).rejects.toThrow(
			/Requirements mode:.*requirements\//,
		);
		expect(await fs.readFile(draft, "utf8")).toBe(after);
	}
	await expect(fs.access(path.join(repo, "requirements", "renamed.md"))).rejects.toHaveProperty("code", "ENOENT");

	const withUri = await edit.execute("deny-mixed-uri", {
		input: patchEnvelope(...updateFile(updateDraft), "*** Add File: local://draft.md", "+not an artifact"),
	});
	expect(withUri.isError).toBe(true);
	expect(withUri.content[0]).toMatchObject({ text: expect.stringContaining("Requirements mode:") });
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
	const shortened: [string, string, string] = ["exports/requirement.md", before.trim(), after.trim()];

	await expect(
		edit.execute("deny-recovered-outside", {
			input: patch(shortened, ["proposal.md", before.trim(), after.trim()]),
		}),
	).rejects.toThrow(/Requirements mode:.*requirements\//);
	expect(await fs.readFile(draft, "utf8")).toBe(before);
	expect(await fs.readFile(outside, "utf8")).toBe(before);

	const allowed = await edit.execute("allow-recovered-draft", { input: patch(shortened) });
	expect(allowed.details).toMatchObject({ diff: expect.stringContaining(after.trim()) });
	expect(await fs.readFile(draft, "utf8")).toBe(after);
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
