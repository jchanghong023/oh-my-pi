import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getProjectDir, removeWithRetries, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import { type Skill as CapabilitySkill, skillCapability } from "../../src/capability/skill";
import { parseArgs } from "../../src/cli/args";
import { handleSkillList, runSkillsCommand } from "../../src/cli/skill-list";
import { applyStartupCwd } from "../../src/cli/startup-cwd";
import { resetSettingsForTest } from "../../src/config/settings";
import { getCapability } from "../../src/discovery";
import { AgentStorage } from "../../src/session/agent-storage";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

// The capability loader walks `os.homedir()` and `getAgentDir()`; isolate both so the developer's
// or CI runner's agent config never leaks into a listing. `directory` is the inspected project.
let tempHome: string;
let directory: string;
let originalAgentDir: string;
let restoreBundledSkills: (() => void) | undefined;

beforeAll(() => {
	// Bundled skills ship with the product but are not part of the custom-dir
	// listing asserted below; stub their loaders like test/skills.test.ts.
	const bundled = getCapability<CapabilitySkill>(skillCapability.id)?.providers.filter(
		provider =>
			provider.id === "bundled-workflows" || provider.id === "bundled-jch" || provider.id === "developer-test-agent",
	);
	const loaders = bundled?.map(provider => spyOn(provider, "load").mockResolvedValue({ items: [] })) ?? [];
	restoreBundledSkills = () => {
		for (const loader of loaders) loader.mockRestore();
	};
});

afterAll(() => {
	restoreBundledSkills?.();
});

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skill-list-home-"));
	directory = path.join(tempHome, "project");
	spyOn(os, "homedir").mockReturnValue(tempHome);
	setAgentDir(path.join(tempHome, ".omp", "agent"));
});

afterEach(async () => {
	spyOn(os, "homedir").mockRestore();
	setAgentDir(originalAgentDir);
	await removeWithRetries(tempHome);
});

async function writeSkill(dir: string, name: string, description = `${name} skill.`): Promise<string> {
	const file = path.join(dir, name, "SKILL.md");
	await Bun.write(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
	return file;
}

describe("runSkillsCommand", () => {
	test("lists skills from custom directories with exactly the public metadata", async () => {
		await writeSkill(path.join(directory, "first"), "calendar");
		const reviewerFile = await writeSkill(path.join(directory, "second"), "reviewer", "Review code.");

		const result = await runSkillsCommand({
			cwd: directory,
			skillsSettings: { customDirectories: [path.join(directory, "first"), path.join(directory, "second")] },
		});

		expect(result.skills.map(skill => skill.name)).toEqual(["calendar", "reviewer"]);
		// Internal `_source`/`containRoot` stay out of the public shape.
		expect(result.skills[1]).toEqual({
			name: "reviewer",
			description: "Review code.",
			filePath: reviewerFile,
			baseDir: path.dirname(reviewerFile),
			source: "custom:user",
			hide: false,
		});
	});

	// The listing agrees with the loader: relative entries resolve against the inspected directory, `~` against home.
	test.each([
		["rel-root", () => path.join(directory, "rel-root")],
		["~/example-skills", () => path.join(tempHome, "example-skills")],
	])("resolves custom directory %s like the loader", async (entry, root) => {
		const file = await writeSkill(root(), "demo");
		await fs.mkdir(directory, { recursive: true });
		const result = await runSkillsCommand({ cwd: directory, skillsSettings: { customDirectories: [entry] } });
		expect(result.skills.map(skill => [skill.name, skill.filePath])).toEqual([["demo", file]]);
	});
});

describe("handleSkillList", () => {
	// `Settings.init({ cwd })` returns an existing singleton unchanged, so start from none.
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		resetSettingsForTest();
		// Release `<agentDir>/agent.db` so Windows can delete the temp home.
		AgentStorage.close();
	});

	/** Runs `handleSkillList` for `cwd`, returning its exit code and captured stdout/stderr. */
	async function list(cwd: string, json: boolean, args: string[] = []) {
		const output = { stdout: "", stderr: "" };
		for (const stream of ["stdout", "stderr"] as const) {
			spyOn(process[stream], "write").mockImplementation(((chunk: string | Uint8Array) => {
				output[stream] += chunk.toString();
				return true;
			}) as typeof process.stdout.write);
		}
		try {
			return { code: await handleSkillList(args, cwd, json), ...output };
		} finally {
			spyOn(process.stdout, "write").mockRestore();
			spyOn(process.stderr, "write").mockRestore();
		}
	}

	test("keeps stdout to TSV rows and sends warnings to stderr", async () => {
		for (const root of ["first", "second"])
			await writeSkill(path.join(directory, root), "calendar", `${root} calendar.`);
		await Bun.write(
			path.join(directory, ".omp", "config.yml"),
			"skills:\n  customDirectories:\n    - first\n    - second\n",
		);

		const { code, stdout, stderr } = await list(directory, false);

		expect(code).toBe(0);
		// `omp skill list | cut -f1` must see skill rows only.
		const rows = stdout.split("\n").filter(Boolean);
		expect(rows).toContain("calendar\tfirst calendar.");
		for (const row of rows) expect(row).toMatch(/^[^\t]+\t/);
		expect(stderr).toContain('warning: name collision: "calendar"');
	});

	test("applies global manualSkills from config and lets a project list clear it", async () => {
		const skillsRoot = path.join(tempHome, "skills");
		for (const name of ["alpha", "beta"]) await writeSkill(skillsRoot, name);
		await Bun.write(
			path.join(getAgentDir(), "config.yml"),
			`skills:\n  customDirectories:\n    - ${JSON.stringify(skillsRoot)}\n  manualSkills:\n    - alpha\n`,
		);
		await fs.mkdir(directory, { recursive: true });
		const hidden = async () => {
			resetSettingsForTest();
			const { code, stdout } = await list(directory, true);
			expect(code).toBe(0);
			const listing: { skills: { name: string; hide: boolean }[] } = JSON.parse(stdout);
			return listing.skills.map(skill => [skill.name, skill.hide]);
		};

		expect(await hidden()).toEqual([
			["alpha", true],
			["beta", false],
		]);
		await Bun.write(path.join(directory, ".omp", "config.yml"), "skills:\n  manualSkills: []\n");
		expect(await hidden()).toEqual([
			["alpha", false],
			["beta", false],
		]);
	});

	test("resolves relative Claude skills from the selected project in both list and launch", async () => {
		await using kit = new LeanSessionKit("cli-list-claude-root-");
		const oldCwd = getProjectDir();
		const override = process.env.CLAUDE_CONFIG_DIR;
		const skillName = "relative-claude-skill";
		const root = "claude-config";
		const expected = await writeSkill(path.join(directory, root, "skills"), skillName);
		await writeSkill(path.join(tempHome, root, "skills"), skillName, "Wrong directory.");
		try {
			process.env.CLAUDE_CONFIG_DIR = root;
			setProjectDir(tempHome);
			const listed = await list(tempHome, true, ["project"]);
			expect(listed.code).toBe(0);
			const result: Awaited<ReturnType<typeof runSkillsCommand>> = JSON.parse(listed.stdout);

			const args = parseArgs(["--cwd", "project"]);
			await applyStartupCwd(args);
			const session = await kit.start({ cwd: args.cwd, skills: undefined, bindProcessState: false });
			expect(result.skills.find(skill => skill.name === skillName)?.filePath).toBe(expected);
			expect(session.skills.find(skill => skill.name === skillName)?.filePath).toBe(expected);
		} finally {
			setProjectDir(oldCwd);
			if (override === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = override;
		}
	});

	test.each(["missing", "file.txt", "file.txt/sub"])("rejects target %s that is not a directory", async target => {
		await Bun.write(path.join(directory, "file.txt"), "not a directory");
		await expect(handleSkillList([target], directory, false)).rejects.toThrow(
			new CliUsageError(`Not a directory: ${path.join(directory, target)}`),
		);
	});
});
