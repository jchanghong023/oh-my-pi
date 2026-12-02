import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createRequirementWriter } from "@oh-my-pi/pi-coding-agent/work-modes/requirements-writer";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { vibeParent } from "../helpers/Ucodingagen20";

const requirementsDir = path.join("docs", "requirements");
const relativeTarget = path.join(requirementsDir, "exports", "requirement.md");
const body = "# Export requirements\r\n\r\n支持 UTF-8。  \r\n\r\n";

async function project(temp: TempDir) {
	const cwd = await fs.realpath(temp.path());
	const target = path.join(cwd, relativeTarget);
	const session = vibeParent(new AsyncJobManager({ onJobComplete: () => {} }), { cwd });
	return { cwd, target, writer: createRequirementWriter(session) };
}

describe("requirement_write", () => {
	it("creates missing directories and saves the exact UTF-8 Markdown without a host", async () => {
		using temp = TempDir.createSync("@omp-requirements-");
		const { target, writer } = await project(temp);
		const result = await writer.execute("save", { target: relativeTarget, body });
		expect(result.details?.path).toBe(target);
		expect(await fs.readFile(target)).toEqual(Buffer.from(body, "utf8"));
	});

	it("replaces an existing requirements file at an absolute target without a host", async () => {
		using temp = TempDir.createSync("@omp-requirements-");
		const { target, writer } = await project(temp);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, "previous draft");
		const result = await writer.execute("update", { target, body });
		expect(result.details?.path).toBe(target);
		expect(await fs.readFile(target, "utf8")).toBe(body);
	});

	it("blocks writes to a restricted requirements folder by either path spelling", async () => {
		await using kit = new LeanSessionKit("@omp-restricted-requirements-");
		const cwd = kit.dir.path();
		const target = path.join(cwd, relativeTarget);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, "previous draft");
		const session = await kit.start({
			hasUI: false,
			settings: Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [path.dirname(relativeTarget)],
			}),
		});
		await session.activateVibeTools([], "requirements");
		const writer = session.getToolByName("requirement_write")!;

		for (const [id, requested] of [
			["relative", relativeTarget],
			["absolute", target],
		] as const) {
			await expect(writer.execute(id, { target: requested, body })).rejects.toThrow("Restricted folder:");
			expect(await fs.readFile(target, "utf8")).toBe("previous draft");
		}
	});

	it("does not create directories when aborted during path resolution", async () => {
		using temp = TempDir.createSync("@omp-requirements-");
		const { cwd, writer } = await project(temp);
		const call = new AbortController();
		const save = writer.execute("save", { target: relativeTarget, body }, call.signal);
		call.abort(new Error("Save cancelled"));
		await expect(save).rejects.toThrow("Save cancelled");
		expect(await fs.readdir(cwd)).toEqual([]);
	});

	it("rejects invalid filenames, traversal, and targets outside the canonical requirements subtree", async () => {
		using temp = TempDir.createSync("@omp-requirements-");
		using outsideTemp = TempDir.createSync("@omp-requirements-outside-");
		const { cwd, target, writer } = await project(temp);
		const outsideDir = await fs.realpath(outsideTemp.path());
		const outside = path.join(outsideDir, "requirement.md");
		await fs.writeFile(outside, "outside draft");
		const allowed = path.join(cwd, requirementsDir);
		const sibling = path.join(cwd, "docs", "requirements-backup");
		await fs.mkdir(allowed, { recursive: true });
		await fs.mkdir(sibling);
		const siblingDraft = path.join(sibling, "requirement.md");
		await fs.writeFile(siblingDraft, "sibling draft");
		await fs.writeFile(path.join(allowed, "not-a-directory"), "");
		const linkType = process.platform === "win32" ? "junction" : "dir";
		await fs.symlink(sibling, path.join(allowed, "sibling-alias"), linkType);
		await fs.symlink(outsideDir, path.join(allowed, "outside-alias"), linkType);
		const rejected = [
			{ target, body, approved: true },
			{ target: path.join(allowed, "Requirement.md"), body },
			{ target: path.join(allowed, "proposal.md"), body },
			{ target: `${target}${path.sep}`, body },
			{ target: `${allowed}${path.sep}exports${path.sep}..${path.sep}requirement.md`, body },
			{ target: "requirement.md", body },
			{ target: siblingDraft, body },
			{ target: outside, body },
			{ target: path.join(allowed, "sibling-alias", "requirement.md"), body },
			{ target: path.join(allowed, "outside-alias", "requirement.md"), body },
			{ target: path.join(allowed, "not-a-directory", "requirement.md"), body },
		];
		for (const [index, input] of rejected.entries()) {
			await expect(writer.execute(`reject-${index}`, input)).rejects.toThrow();
		}
		expect(await fs.readFile(outside, "utf8")).toBe("outside draft");
		expect(await fs.readFile(siblingDraft, "utf8")).toBe("sibling draft");
		expect((await fs.readdir(allowed)).sort()).toEqual(["not-a-directory", "outside-alias", "sibling-alias"]);
		expect(await Bun.file(target).exists()).toBe(false);
	});
});
