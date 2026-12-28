import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { getWslWindowsHomeCandidate, runHostProbe } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import { getBundledJchResourceRoot, loadBundledJchSkills } from "@oh-my-pi/pi-coding-agent/discovery/bundled-jch";
import {
	type LoadSkillsOptions,
	loadSkillPrompt,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocation,
	type Skill,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import {
	__resetDirsFromEnvForTests,
	getAgentDir,
	removeWithRetries,
	setAgentDir,
	setProfile,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { stubBundledSkills } from "./helpers/tcodingagen30-discovery-builtin";
import { restoreEnvValue } from "./helpers/settings-test-state";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");
const first = path.join(collisionFixturesDir, "first");
const second = path.join(collisionFixturesDir, "second");
const mirror = path.join(collisionFixturesDir, "mirror");
const nested = path.join(collisionFixturesDir, "nested", "second");
const skillFile = (root: string, name = "calendar") => path.join(root, name, "SKILL.md");

/** Every named built-in skill source off; plugin providers stay out via the isolated home below. */
const DISABLE_ALL_BUILTIN_SKILLS = {
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
};
/** Third-party toggles off, OMP-native agents toggles left at their default (on). */
const THIRD_PARTY_OFF = { enableClaudeProject: false, enablePiUser: false, enablePiProject: false };

/** Loads only `customDirectories`, with every built-in source off. */
const loadCustom = (customDirectories: string[], options: LoadSkillsOptions = {}) =>
	loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories, ...options });

const names = (skills: Skill[]) => skills.map(skill => skill.name).sort();
const fileOf = (skills: Skill[], name: string) => skills.find(skill => skill.name === name)?.filePath;

/** Writes `<root>/<dir>/SKILL.md` for each entry: extra frontmatter lines, or a full file when it starts with `---`. */
async function writeSkills(root: string, skills: Record<string, string>): Promise<void> {
	for (const dir in skills) {
		const body = skills[dir]!;
		await Bun.write(
			skillFile(root, dir),
			body.startsWith("---") ? body : `---\nname: ${dir}\n${body}\n---\n\n# ${dir}\n`,
		);
	}
}

async function copySkill(from: string, to: string): Promise<void> {
	await fs.mkdir(path.dirname(to), { recursive: true });
	await fs.copyFile(from, to);
}

// Every provider resolves user-level roots from `os.homedir()` and the agent dir; point both at an
// empty temp home so real `~/.omp/plugins` and `~/.agents/skills` installs never leak in. Bun fixes
// `os.homedir()` at process start on POSIX, so HOME alone is not enough.
const isolatedEnvKeys = [
	"HOME",
	"USERPROFILE",
	"PI_CODING_AGENT_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
	"CLAUDE_CONFIG_DIR",
] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
	isolatedEnvKeys.map(key => [key, process.env[key]]),
);
let isolatedHome = "";
let restoreBundledSkills: (() => void) | undefined;
// Re-armed before every test: an inner `mockRestore()` restores the real function, not this spy.
const isolateHomedir = () => spyOn(os, "homedir").mockReturnValue(isolatedHome);

beforeAll(async () => {
	isolatedHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-")));
	// Bundled skills do not live under HOME or obey foreign CLI source toggles.
	restoreBundledSkills = stubBundledSkills();
	isolateHomedir();
	for (const key of ["HOME", "USERPROFILE"] as const) {
		process.env[key] = isolatedHome;
		Bun.env[key] = isolatedHome;
	}
	delete process.env.CLAUDE_CONFIG_DIR;
	delete Bun.env.CLAUDE_CONFIG_DIR;
	setAgentDir(path.join(isolatedHome, ".omp", "agent"));
});
beforeEach(() => {
	isolateHomedir();
});
afterAll(async () => {
	restoreBundledSkills?.();
	for (const key of isolatedEnvKeys) restoreEnvValue(key, originalEnv[key]);
	isolateHomedir().mockRestore();
	__resetDirsFromEnvForTests();
	await removeWithRetries(isolatedHome);
});

describe("skill discovery", () => {
	const expectedFixtureSkillOrder = [
		"bad--name",
		"different-name",
		"Invalid_Name",
		"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
		"unknown-field",
		"valid-skill",
	];

	it("loadSkillsFromDir loads a skills root sorted case-insensitively, and nothing from a missing dir or a skill dir", async () => {
		const { skills, warnings } = await loadSkillsFromDir({ dir: fixturesDir, source: "test" });
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.find(skill => skill.name === "valid-skill")).toMatchObject({
			description: "A valid skill for testing purposes.",
			source: "test",
		});
		expect(warnings).toHaveLength(0);

		expect(await loadSkillsFromDir({ dir: "/non/existent/path", source: "test" })).toEqual({
			skills: [],
			warnings: [],
		});
		expect((await loadSkillsFromDir({ dir: path.join(fixturesDir, "valid-skill"), source: "test" })).skills).toEqual(
			[],
		);
		// Reserved (namespaced) raw names are rejected too.
		expect(
			(await loadSkillsFromDir({ dir: path.join(collisionFixturesDir, "squatter"), source: "custom:project" }))
				.skills,
		).toEqual([]);
	});

	it("loads customDirectories sorted, with no built-in leakage when built-ins are disabled", async () => {
		const { skills } = await loadCustom([fixturesDir]);
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.every(skill => skill.source.startsWith("custom"))).toBe(true);
		expect((await loadSkills(DISABLE_ALL_BUILTIN_SKILLS)).skills).toHaveLength(0);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected?: string[]; drops?: string }>([
		{ name: "includeSkills exact name", options: { includeSkills: ["valid-skill"] }, expected: ["valid-skill"] },
		{ name: "includeSkills glob", options: { includeSkills: ["valid-*"] }, expected: ["valid-skill"] },
		{ name: "empty includeSkills", options: { includeSkills: [] }, expected: undefined },
		{ name: "ignoredSkills exact name", options: { ignoredSkills: ["valid-skill"] }, drops: "valid-skill" },
		{ name: "ignoredSkills glob", options: { ignoredSkills: ["valid-*"] }, drops: "valid-skill" },
		{
			name: "ignoredSkills overriding includeSkills",
			options: { includeSkills: ["valid-*"], ignoredSkills: ["valid-skill"] },
			expected: [],
		},
	])("filters by $name", async ({ options, expected, drops }) => {
		const all = names((await loadCustom([fixturesDir])).skills);
		const filtered = names((await loadCustom([fixturesDir], options)).skills);
		expect(filtered).toEqual(expected ?? all.filter(name => name !== drops));
	});

	it("skips enabled:false skills and hides disable-model-invocation skills (Agent Skills spec)", async () => {
		await using temp = await TempDir.create("omp-skill-frontmatter-");
		await writeSkills(temp.path(), {
			"disabled-skill": "description: Should not be discovered.\nenabled: false",
			"hidden-by-spec": "description: Hidden via the standard field.\ndisable-model-invocation: true",
		});
		const { skills } = await loadCustom([temp.path()]);
		expect(skills.map(skill => [skill.name, skill.hide])).toEqual([["hidden-by-spec", true]]);
	});

	it("expands ~ in customDirectories", async () => {
		await using home = await TempDir.create("pi-skills-tilde-home-");
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
		await writeSkills(home.join("skills-dir"), { "tilde-skill": "description: From a tilde directory." });
		try {
			expect(names((await loadCustom(["~/skills-dir"])).skills)).toEqual(["tilde-skill"]);
		} finally {
			homedirSpy.mockRestore();
		}
	});

	it("fork regression: discovers Claude user skills by default and gives project skills the bare name", async () => {
		await using home = await TempDir.create("omp-claude-skills-home-");
		await using project = await TempDir.create(path.join(home.path(), "project-"));
		const userSkills = home.join(".claude", "skills");
		const projectSkills = project.join(".claude", "skills");
		await writeSkills(userSkills, {
			"claude-user-only": "description: Skill installed for the user.",
			"claude-shared": "description: User's version of the shared skill.",
		});
		await writeSkills(projectSkills, {
			"claude-shared": "description: Project's version of the shared skill.",
		});
		using _home = spyOn(os, "homedir").mockReturnValue(home.path());

		const { skills } = await loadSkills({ cwd: project.path() });
		expect(fileOf(skills, "claude-user-only")).toBe(skillFile(userSkills, "claude-user-only"));
		expect(fileOf(skills, "claude-shared")).toBe(skillFile(projectSkills, "claude-shared"));
	});

	describe("~/.agents/skills", () => {
		/** Loads with `home` as the user home and a skill written under `home/<relative>/<name>`. */
		async function loadWithHomeSkill(relative: string, name: string, options: LoadSkillsOptions) {
			await using home = await TempDir.create("pi-agents-home-");
			await using cwd = await TempDir.create("pi-agents-cwd-");
			await writeSkills(home.join(relative), { [name]: "description: A home skill." });
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
			try {
				return (await loadSkills({ ...options, cwd: cwd.path() })).skills;
			} finally {
				homedirSpy.mockRestore();
			}
		}

		it("still loads with the third-party toggles off, unless enableAgentsUser is false (#2401)", async () => {
			const on = await loadWithHomeSkill(".agents/skills", "user-agents-skill", THIRD_PARTY_OFF);
			expect(on.some(skill => skill.name === "user-agents-skill" && skill.source === "agents:user")).toBe(true);
			const off = await loadWithHomeSkill(".agents/skills", "opted-out", {
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableAgentsUser: false,
			});
			expect(off.some(skill => skill.name === "opted-out")).toBe(false);
		});

		it("does not re-enable third-party providers via the agents toggles (PR #2405)", async () => {
			const skills = await loadWithHomeSkill(".config/opencode/skills", "leaked-opencode", THIRD_PARTY_OFF);
			expect(skills.some(skill => skill.name === "leaked-opencode")).toBe(false);
		});

		// The WSL candidate maps USERPROFILE to `/mnt/<drive>/...`, which a Windows host cannot resolve.
		it.skipIf(process.platform === "win32")("loads the Windows host's skills under WSL (#3779)", async () => {
			await using hostHome = await TempDir.create("pi-agents-wsl-host-");
			await using cwd = await TempDir.create("pi-agents-wsl-cwd-");
			await writeSkills(hostHome.join(".agents/skills"), {
				"wsl-host-skill": "description: From WSL host USERPROFILE",
			});
			const saved = {
				WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
				WSL_INTEROP: process.env.WSL_INTEROP,
				USERPROFILE: process.env.USERPROFILE,
			};
			const previousPlatform = process.platform;
			Object.defineProperty(process, "platform", { value: "linux" });
			process.env.WSL_DISTRO_NAME = "Ubuntu";
			delete process.env.WSL_INTEROP;
			process.env.USERPROFILE = hostHome.path();
			try {
				const { skills } = await loadSkills({ ...THIRD_PARTY_OFF, cwd: cwd.path() });
				expect(skills.find(skill => skill.name === "wsl-host-skill")).toMatchObject({
					source: "agents:user",
					filePath: skillFile(hostHome.join(".agents/skills"), "wsl-host-skill"),
				});
			} finally {
				for (const key in saved) restoreEnvValue(key, saved[key as keyof typeof saved]);
				Object.defineProperty(process, "platform", { value: previousPlatform });
			}
		});

		it("maps a Windows profile to the WSL mount, from USERPROFILE or through interop (#3779)", () => {
			const base = { platform: "linux" as const, wslPath: () => undefined };
			expect(
				getWslWindowsHomeCandidate({
					...base,
					env: { WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\alice" },
				}),
			).toBe("/mnt/c/Users/alice");
			expect(
				getWslWindowsHomeCandidate({
					platform: "linux",
					env: { WSL_DISTRO_NAME: "Ubuntu" },
					windowsUserProfile: () => "C:\\Users\\alice",
					wslPath: () => "/mnt/c/Users/alice",
				}),
			).toBe("/mnt/c/Users/alice");
		});

		it("kills a host probe that never exits, and returns trimmed stdout from one that succeeds (#8402)", () => {
			// Real OS timer: spawnSync's `timeout` must actually kill a blocked child.
			const start = performance.now();
			expect(runHostProbe([process.execPath, "-e", "await Bun.sleep(60_000)"], 25)).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1_000);
			expect(runHostProbe([process.execPath, "-e", "process.stdout.write('  host-home  ')"])).toBe("host-home");
		});
	});
});

describe("manual skill visibility", () => {
	it("hides exact matches without removing them, on top of frontmatter visibility, while ignored matches are removed", async () => {
		await using temp = await TempDir.create("manual-skills-");
		await writeSkills(temp.path(), {
			"valid-skill": "description: Valid",
			"other-skill": "description: Other",
			hidden: "description: Hidden\nhide: true",
			"explicit-false": "description: Explicitly visible\nhide: false",
		});
		const { skills } = await loadCustom([temp.path()], { manualSkills: ["valid-skill", "explicit-false"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["explicit-false", true],
			["hidden", true],
			["other-skill", false],
			["valid-skill", true],
		]);
		const ignored = await loadCustom([temp.path()], {
			manualSkills: ["valid-skill"],
			ignoredSkills: ["valid-skill"],
		});
		expect(names(ignored.skills)).not.toContain("valid-skill");
	});

	it("lists only the first custom skill and applies manual patterns to that winner", async () => {
		const hidden = await loadCustom([first, second, nested], { manualSkills: ["calend*"] });
		expect(hidden.skills.map(skill => [skill.name, skill.hide])).toEqual([["calendar", true]]);
		const { skills } = await loadCustom([first, second, mirror]);
		expect(names(skills)).toEqual(["calendar"]);
		await using project = await TempDir.create("manual-skills-prompt-");
		const prompt = await buildSystemPrompt({
			cwd: project.path(),
			contextFiles: [],
			rules: [],
			toolNames: ["read"],
			skills,
		});
		const text = prompt.systemPrompt.join("\n");
		expect(text).toContain("First calendar skill.");
		expect(text).not.toContain("Second calendar skill.");
	});
});

describe("bundled JCH skill discovery", () => {
	it("advertises design and web API skills but keeps interviews, review decisions and C Shell manual", async () => {
		await using project = await TempDir.create(path.join(isolatedHome, "jch-discovery-"));
		restoreBundledSkills?.();
		try {
			const { skills } = await loadCustom([], { cwd: project.path() });
			const bundled = skills.filter(skill => skill._source?.provider === "bundled-jch");
			expect(names(bundled)).toEqual([
				"jch-codebase-design",
				"jch-grill-me",
				"jch-review-decide",
				"jch-run-csh-serial",
				"jch-web-api",
			]);
			const { systemPrompt } = await buildSystemPrompt({
				cwd: project.path(),
				contextFiles: [],
				rules: [],
				toolNames: ["read"],
				skills: bundled,
			});
			const prompt = systemPrompt.join("\n");
			expect(prompt).toContain("jch-codebase-design");
			expect(prompt).toContain("jch-web-api");
			expect(prompt).not.toContain("jch-grill-me");
			expect(prompt).not.toContain("jch-review-decide");
			expect(prompt).not.toContain("jch-run-csh-serial");
		} finally {
			restoreBundledSkills = stubBundledSkills();
		}
	});

	it("discovers and repairs JCH skills in the host's writable agent directory", async () => {
		await using temp = await TempDir.create(path.join(isolatedHome, "jch-cache-repair-"));
		const previousAgent = getAgentDir();
		const defaultAgent = temp.join("default");
		const agentDir = temp.join("host");
		await Bun.write(path.join(defaultAgent, "cache"), "Not a directory");
		setAgentDir(defaultAgent);
		restoreBundledSkills?.();
		try {
			const discover = async () => (await loadCustom([], { cwd: temp.path(), agentDir })).skills;
			const skills = await discover();
			const skill = skills.find(candidate => candidate.name === "jch-codebase-design")!;
			expect(skill.filePath).toBe(path.join(getBundledJchResourceRoot(agentDir), "jch-codebase-design", "SKILL.md"));
			const linkedDocument = path.join(skill.baseDir, "DEEPENING.md");
			const originalBody = (await loadSkillPrompt(skill)).body;
			await Promise.all([fs.unlink(skill.filePath), fs.unlink(linkedDocument)]);

			const loaded = await loadSkillPrompt(skill, {
				skillRediscoveryHost: () => ({ skills, refreshSkills: discover }),
			});
			expect(loaded.skill.filePath).toBe(skill.filePath);
			expect(loaded.body).toBe(originalBody);
			await expect(fs.readFile(linkedDocument, "utf8")).resolves.toContain("## Dependency categories");
		} finally {
			setAgentDir(previousAgent);
			restoreBundledSkills = stubBundledSkills();
		}
	});

	it("retries JCH resource cache preparation after an unusable directory is fixed", async () => {
		await using temp = await TempDir.create("jch-cache-retry-");
		const agentDir = temp.join("agent");
		const blockedPath = path.join(agentDir, "cache");
		await Bun.write(blockedPath, "Not a directory");
		const context = { cwd: temp.path(), home: temp.path(), repoRoot: null, agentDir };

		const unavailable = await loadBundledJchSkills(context);
		expect(unavailable.items).toEqual([]);
		expect(unavailable.warnings?.[0]).toContain(
			`Failed to prepare bundled JCH skills at ${getBundledJchResourceRoot(agentDir)}`,
		);

		await fs.unlink(blockedPath);
		const recovered = await loadBundledJchSkills(context);
		const grillMe = recovered.items.find(skill => skill.name === "jch-grill-me");
		expect(grillMe?.path).toBe(path.join(getBundledJchResourceRoot(agentDir), "jch-grill-me", "SKILL.md"));
		expect(await Bun.file(grillMe!.path).exists()).toBe(true);
	});
});

describe("collision handling", () => {
	it.each([false, true])("merges default skills into named profiles (relocated: %s)", async relocated => {
		await using project = await TempDir.create(path.join(isolatedHome, "skills-profile-"));
		const root = project.join("config");
		const previous = process.env.OMP_CONFIG_ROOT;
		const previousAgent = getAgentDir();
		try {
			process.env.OMP_CONFIG_ROOT = root;
			const defaultAgent = relocated ? project.join("relocated-agent") : path.join(root, "agent");
			setAgentDir(defaultAgent);
			setProfile("work");
			const defaults = path.join(defaultAgent, "skills");
			const profile = path.join(root, "profiles/work/agent/skills");
			const local = project.join(".omp/skills");
			for (const dir of [defaults, project.join(".codex/skills")]) {
				await writeSkills(dir, {
					shared: "description: Shared",
					personal: "description: Personal",
					local: "description: Local",
				});
			}
			await writeSkills(profile, { personal: "description: Profile", local: "description: Profile" });
			await writeSkills(local, { local: "description: Project" });
			const { skills } = await loadSkills({ cwd: project.path() });
			expect(fileOf(skills, "shared")).toBe(skillFile(defaults, "shared"));
			expect(fileOf(skills, "personal")).toBe(skillFile(profile, "personal"));
			expect(fileOf(skills, "local")).toBe(skillFile(local, "local"));
			setProfile("other");
			const other = await loadSkills({ cwd: project.path() });
			expect(fileOf(other.skills, "personal")).toBe(skillFile(defaults, "personal"));
		} finally {
			restoreEnvValue("OMP_CONFIG_ROOT", previous);
			setAgentDir(previousAgent);
		}
	});

	it("prefers bundled skills over Codex and Codex over other sources", async () => {
		await using project = await TempDir.create(path.join(isolatedHome, "skills-priority-"));
		for (const root of [".codex", ".claude", ".agents"]) {
			await writeSkills(project.join(root, "skills"), {
				"jch-grill-me": "description: External interview",
				calendar: `---\nname: calendar\ndescription: Calendar\n---\nCalendar from ${root}`,
			});
		}
		await writeSkills(project.join(".omp/skills"), { "jch-grill-me": "description: Project interview" });
		restoreBundledSkills?.();
		try {
			const { skills } = await loadSkills({ cwd: project.path(), customDirectories: [first] });
			const interviews = skills.filter(skill => skill.name.endsWith("jch-grill-me"));
			expect(interviews.map(skill => skill._source?.provider)).toEqual(["bundled-jch"]);
			const dashboard = (await loadAllExtensions(project.path(), [], undefined, undefined, skills)).filter(
				row => row.kind === "skill" && row.name === "jch-grill-me",
			);
			expect(dashboard.filter(row => row.state === "active").map(row => row.path)).toEqual(
				interviews.map(skill => skill.filePath),
			);
			expect(dashboard.find(row => row.path === skillFile(project.join(".omp/skills"), "jch-grill-me"))?.state).toBe(
				"shadowed",
			);
			expect(skills.filter(skill => skill.name.endsWith("calendar")).map(skill => skill.filePath)).toEqual([
				skillFile(project.join(".codex/skills")),
			]);
			const resource = await new SkillProtocolHandler().resolve(parseInternalUrl("skill://calendar")!, { skills });
			expect(resource.content).toContain("Calendar from .codex");
		} finally {
			restoreBundledSkills = stubBundledSkills();
		}
	});

	it("prefers the Codex path even when Claude and Codex link to the same skill", async () => {
		await using project = await TempDir.create(path.join(isolatedHome, "symlinked-skill-priority-"));
		const claude = project.join(".claude/skills");
		const codex = project.join(".codex/skills");
		await writeSkills(claude, { calendar: "description: Shared calendar" });
		const codexFile = skillFile(codex);
		if (process.platform === "win32") {
			await fs.mkdir(codex, { recursive: true });
			await fs.symlink(path.dirname(skillFile(claude)), path.dirname(codexFile), "junction");
		} else {
			await fs.mkdir(path.dirname(codexFile), { recursive: true });
			await fs.symlink(skillFile(claude), codexFile);
		}
		const { skills } = await loadSkills({ cwd: project.path() });
		expect(fileOf(skills, "calendar")).toBe(codexFile);
	});

	it("keeps custom directory precedence over other project skills", async () => {
		await using project = await TempDir.create(path.join(isolatedHome, "skills-provider-copies-"));
		await copySkill(skillFile(first), skillFile(project.join(".claude/skills")));
		const { skills } = await loadCustom([second], { enableClaudeProject: true, cwd: project.path() });
		expect(names(skills)).toEqual(["calendar"]);
		expect(fileOf(skills, "calendar")).toBe(skillFile(second));
	});

	it("refuses a raw skill name that claims a namespaced address", async () => {
		const { skills, warnings } = await loadCustom([path.join(collisionFixturesDir, "squatter"), first, second]);
		expect(names(skills)).toEqual(["calendar"]);
		expect(warnings.some(warning => warning.message.includes("path separator"))).toBe(true);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected: string[] }>([
		{
			name: "keeps the bare winner when includeSkills names it directly",
			options: { includeSkills: ["calendar"] },
			expected: ["calendar"],
		},
	])("$name", async ({ options, expected }) => {
		const { skills } = await loadCustom([first, second], options);
		expect(skills.map(skill => skill.name)).toEqual(expected);
		if (expected[0] === "calendar") expect(skills[0]!.filePath).toBe(skillFile(first));
	});
});

describe("parseSkillInvocation", () => {
	const shellPath = `\${HOME}/bin`;
	it.each([
		["a bare leading command", "/skill:foo", { name: "foo", args: "", prompt: "/skill:foo" }],
		[
			"args after the first space",
			"/skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		[
			"a name ended by a newline",
			"/skill:foo\nfocus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo\nfocus on auth" },
		],
		[
			"leading whitespace",
			"  /skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		// Mid-prompt tokens thread the surrounding prose through as args (#3913).
		[
			"a mid-prompt token after typed text",
			"fix the auth bug /skill:security-scan ",
			{ name: "security-scan", args: "fix the auth bug", prompt: "fix the auth bug /skill:security-scan" },
		],
		[
			"prose on both sides",
			"leading /skill:foo trailing",
			{ name: "foo", args: "leading trailing", prompt: "leading /skill:foo trailing" },
		],
		[
			"embedded newlines",
			"explain this\nthen use /skill:security-scan ",
			{
				name: "security-scan",
				args: "explain this\nthen use",
				prompt: "explain this\nthen use /skill:security-scan",
			},
		],
		// `$echo`, `${HOME}`, `$200` are not python commands, so the embedded skill still counts.
		[
			"`$` followed by prose",
			"$echo /skill:reviewer",
			{ name: "reviewer", args: "$echo", prompt: "$echo /skill:reviewer" },
		],
		[
			"a braced shell variable prefix",
			`${shellPath} /skill:foo`,
			{ name: "foo", args: shellPath, prompt: `${shellPath} /skill:foo` },
		],
		[
			"a collision-namespaced skill mid-prompt",
			"fix the bug /skill:superpowers/tdd focus on auth",
			{
				name: "superpowers/tdd",
				args: "fix the bug focus on auth",
				prompt: "fix the bug /skill:superpowers/tdd focus on auth",
			},
		],
	])("parses %s", (_case, input, expected) => {
		expect(parseSkillInvocation(input)).toEqual(expected);
	});

	it.each([
		["the bare `/skill:` prefix", "/skill:"],
		["another slash command's args", "/compact /skill:security-scan"],
		["another slash command with args after the token", "/goal set /skill:foo focus on auth"],
		["the bash tool", "!echo /skill:reviewer"],
		["the bash tool (excluded)", "!!echo /skill:reviewer"],
		["the bash tool after whitespace", "   !echo /skill:reviewer"],
		["the python tool", "$ run.py /skill:foo"],
		["the python tool (excluded)", "$$ run.py /skill:foo"],
		["the python tool with a tab", "$\trun /skill:foo"],
		["text without a token", "no skill token here"],
		["a slash glued to a preceding character", "https://example.com/skill:foo"],
		["more than one namespace segment", "see /skill:foo/bar/baz"],
		["a trailing namespace slash", "see /skill:foo/"],
	])("does not invoke a skill from %s", (_case, input) => {
		expect(parseSkillInvocation(input)).toBeUndefined();
	});

	it("invokes every skill that mid-prompt completion suggests, namespaced ones included", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "skill:tdd", description: "Local test-driven development" },
				{ name: "skill:superpowers/tdd", description: "Plugin test-driven development" },
			],
			os.tmpdir(),
		);
		const before = "fix the bug /skill:";
		const lines = [`${before} focus on auth`];
		const suggestions = await provider.getSuggestions(lines, 0, before.length);
		expect(suggestions?.items.map(item => item.value)).toEqual(
			expect.arrayContaining(["skill:tdd", "skill:superpowers/tdd"]),
		);
		for (const item of suggestions?.items ?? []) {
			const accepted = provider.applyCompletion(lines, 0, before.length, item, suggestions?.prefix ?? "");
			expect(parseSkillInvocation(accepted.lines[0]!)?.name).toBe(item.value.slice("skill:".length));
		}
	});
});
