import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { shortenPath, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import * as piUtils from "@oh-my-pi/pi-utils";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { clearWorktrees, listWorktrees } from "../../src/cli/worktree-cli";
import { Settings } from "../../src/config/settings";
import * as client from "../../src/ovnfs/client";
import * as daemon from "../../src/ovnfs/daemon";
import { SessionManager } from "../../src/session/session-manager";
import { sessionDirForCwd } from "../../src/session/session-paths";
import {
	canAutoCreateWorktree,
	createSessionWorktree,
	decideWorktreeExit,
	formatSessionWorktreeSummary,
	inspectSessionWorktree,
	planWorktreeExit,
	removeExitWorktrees,
	removeSessionWorktree,
	runSessionWorktreeHook,
	type SessionWorktreeResult,
	type SessionWorktreeState,
	type WorktreeExitPolicy,
} from "../../src/session/session-worktree";
import { managedGitWorktrees } from "../../src/worktree/git-managed";
import { makeAssistantMessage } from "../session-manager/helpers";

const clean: SessionWorktreeState = { dirty: false, moved: false, offBranch: false };
const allSet: SessionWorktreeState = { dirty: true, moved: true, offBranch: true };

/** Setting overrides under which `/wt` makes linked git worktrees even where ovnfs is installed. */
const NO_OVNFS = { "ovnfs.path": "/nonexistent/ovnfs" };

describe("decideWorktreeExit", () => {
	it.each([
		["keep ignores state", "keep", allSet, "keep"],
		["ask prompts even when clean", "ask", clean, "prompt"],
		["remove removes a clean worktree", "remove", clean, "remove"],
		["remove prompts when dirty", "remove", { ...clean, dirty: true }, "prompt"],
		["remove prompts when the branch moved", "remove", { ...clean, moved: true }, "prompt"],
		["remove prompts when HEAD left the branch", "remove", { ...clean, offBranch: true }, "prompt"],
		["force removes without prompting whatever the state", "force", allSet, "remove"],
	] as const)("%s", (_name, policy, state, action) => {
		expect(decideWorktreeExit(policy, state)).toBe(action);
	});
});

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function worktreePaths(repo: string): string[] {
	return git(repo, "worktree", "list", "--porcelain")
		.split("\n")
		.filter(line => line.startsWith("worktree "))
		.map(line => path.resolve(line.slice("worktree ".length)));
}

function branchSha(repo: string, branch: string): string | null {
	const r = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
		cwd: repo,
		stdout: "pipe",
	});
	return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

const exists = (p: string) =>
	fs.stat(p).then(
		() => true,
		() => false,
	);

/** Commits a new file `name`; returns the new HEAD. */
const commitFile = async (cwd: string, name: string) => {
	await Bun.write(path.join(cwd, name), "x\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-q", "-m", `add ${name}`);
	return git(cwd, "rev-parse", "HEAD");
};

/** Gives `repo` its own hooks directory, so the host's global hooks never run, with `script` as `post-checkout`. */
const installHook = async (repo: string, script: string) => {
	const hooks = path.join(path.dirname(repo), "hooks");
	await Bun.write(path.join(hooks, "post-checkout"), `#!/bin/sh\n${script}\n`);
	await fs.chmod(path.join(hooks, "post-checkout"), 0o755);
	git(repo, "config", "core.hooksPath", hooks);
};

/** Plans exit with warnings dropped; `confirm` answers prompts (default: none may come). */
const plan = (worktrees: SessionWorktreeResult[], policy: WorktreeExitPolicy, confirm?: () => Promise<boolean>) =>
	planWorktreeExit(
		worktrees,
		policy,
		confirm ??
			(async () => {
				throw new Error(`${policy} must not prompt here`);
			}),
		() => {},
	);

/** Runs the post-checkout hook for `wt`, counting rescans; `rescan` runs inside each. */
async function runHook(
	wt: SessionWorktreeResult,
	rescan: () => Promise<void> = async () => {},
	disposed = () => false,
) {
	let rescans = 0;
	const warnings = await runSessionWorktreeHook(wt, {
		get isDisposed() {
			return disposed();
		},
		refreshSkillsAndCommands: async () => {
			rescans++;
			await rescan();
		},
	});
	return { warnings, rescans };
}

describe("session worktree helpers (real git)", () => {
	let root: string;
	let repo: string;
	let savedEnv: string | undefined;
	let savedCwd: string;
	const branch = "wt/test-session";

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-wt-")));
		repo = path.join(root, "repo");
		await fs.mkdir(repo);
		savedEnv = process.env.OMP_WORKTREE_DIR;
		savedCwd = process.cwd();
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "core.autocrlf", "false");
		await Bun.write(path.join(repo, "tracked.txt"), "base\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.chdir(savedCwd);
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		await fs.rm(root, { recursive: true, force: true });
	});

	const create = (name = branch) => createSessionWorktree(repo, Settings.isolated(NO_OVNFS), name);

	it("offers a worktree only in a primary checkout with commits", async () => {
		const plain = path.join(root, "plain");
		const unborn = path.join(root, "unborn");
		await fs.mkdir(plain);
		await fs.mkdir(unborn);
		git(unborn, "init", "-q");
		await expect(createSessionWorktree(unborn, Settings.isolated(NO_OVNFS), branch)).rejects.toThrow(
			"has no commits",
		);
		expect(await exists(path.join(root, "wt"))).toBe(false);
		const wt = await create();
		expect(await canAutoCreateWorktree(repo)).toBe(true);
		expect(await canAutoCreateWorktree(plain)).toBe(false);
		expect(await canAutoCreateWorktree(unborn)).toBe(false);
		expect(await canAutoCreateWorktree(wt.path)).toBe(false);
	});

	it("removes a clean worktree and deletes its branch", async () => {
		const wt = await create();
		expect(worktreePaths(repo)).toContain(wt.path);
		expect(await inspectSessionWorktree(wt)).toEqual(clean);
		await removeSessionWorktree(wt, false);
		expect(await exists(wt.path)).toBe(false);
		expect(worktreePaths(repo)).not.toContain(wt.path);
		expect(branchSha(repo, branch)).toBeNull();
	});

	it("reports creation when the ownership marker cannot be written", async () => {
		const writeFile = fs.writeFile.bind(fs);
		vi.spyOn(fs, "writeFile").mockImplementation(((...args: Parameters<typeof fs.writeFile>) =>
			String(args[0]).endsWith("omp-session-worktree")
				? Promise.reject(new Error("read-only"))
				: writeFile(...args)) as typeof fs.writeFile);
		const wt = await createSessionWorktree(repo, Settings.isolated(NO_OVNFS), branch, { session: "session-1" });
		expect(wt.created).toBe(true);
		expect(wt.ownershipWarning).toContain("ownership unconfirmed");
		expect(wt.ownershipWarning).toContain("will not be removed automatically on exit");
		expect(await exists(wt.path)).toBe(true);
		expect(worktreePaths(repo)).toContain(wt.path);
		expect(branchSha(repo, branch)).toBe(wt.baseCommit);
		const warnings: string[] = [];
		expect(
			await planWorktreeExit(
				[wt],
				"remove",
				async () => true,
				message => warnings.push(message),
			),
		).toEqual([]);
		expect(warnings).toEqual([`Kept worktree ${shortenPath(wt.path)}: its ownership marker is missing.`]);
	});

	it("keeps the branch at the new commit when the worktree moved", async () => {
		const wt = await create();
		const tip = await commitFile(wt.path, "new.txt");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, moved: true });
		await removeSessionWorktree(wt, true);
		expect(await exists(wt.path)).toBe(false);
		expect(worktreePaths(repo)).not.toContain(wt.path);
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("prompts instead of removing when commits exist only on a detached HEAD", async () => {
		const wt = await create();
		git(wt.path, "switch", "-q", "--detach");
		await commitFile(wt.path, "detached.txt");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, offBranch: true });
		const prompts: string[] = [];
		const plan = await planWorktreeExit(
			[wt],
			"remove",
			async (_title, message) => {
				prompts.push(message);
				return false;
			},
			() => {},
		);
		expect(plan).toEqual([]);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(`HEAD is not on ${branch}`);
		expect(await exists(wt.path)).toBe(true);
	});

	it("reports moved from the source repo when the worktree dir was deleted externally", async () => {
		const wt = await create();
		await commitFile(wt.path, "new.txt");
		await fs.rm(wt.path, { recursive: true, force: true });
		git(repo, "worktree", "prune");
		expect(worktreePaths(repo)).not.toContain(wt.path);
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, moved: true });
	});

	it("starts from committed HEAD and leaves staged, unstaged, and untracked changes in the source", async () => {
		await Bun.write(path.join(repo, "tracked.txt"), "edited\n");
		await Bun.write(path.join(repo, "staged.txt"), "s\n");
		git(repo, "add", "staged.txt");
		await Bun.write(path.join(repo, "untracked.txt"), "u\n");
		const wt = await create();
		expect(wt.created).toBe(true);
		expect(wt.baseCommit).toBe(git(repo, "rev-parse", "HEAD"));
		expect(await Bun.file(path.join(wt.path, "tracked.txt")).text()).toBe("base\n");
		expect(await exists(path.join(wt.path, "staged.txt"))).toBe(false);
		expect(await exists(path.join(wt.path, "untracked.txt"))).toBe(false);
		expect(git(wt.path, "status", "--porcelain")).toBe("");
		expect(await Bun.file(path.join(repo, "tracked.txt")).text()).toBe("edited\n");
		expect(await Bun.file(path.join(repo, "staged.txt")).text()).toBe("s\n");
		expect(await Bun.file(path.join(repo, "untracked.txt")).text()).toBe("u\n");
		expect(git(repo, "diff", "--name-only")).toBe("tracked.txt");
		expect(git(repo, "diff", "--cached", "--name-only")).toBe("staged.txt");
		expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("untracked.txt");
		expect(await inspectSessionWorktree(wt)).toEqual(clean);
		await Bun.write(path.join(wt.path, "tracked.txt"), "wt edit\n");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, dirty: true });
	});

	it("fork regression: reusing a worktree preserves both checkouts' staged, unstaged, and untracked content", async () => {
		const target = await create();
		for (const [cwd, label] of [
			[repo, "source"],
			[target.path, "target"],
		] as const) {
			await Bun.write(path.join(cwd, "tracked.txt"), `${label} staged\n`);
			git(cwd, "add", "tracked.txt");
			await Bun.write(path.join(cwd, "tracked.txt"), `${label} unstaged\n`);
			await Bun.write(path.join(cwd, "scratch.txt"), `${label} untracked\n`);
		}

		expect(await create()).toMatchObject({ path: target.path, created: false });

		for (const [cwd, label] of [
			[repo, "source"],
			[target.path, "target"],
		] as const) {
			expect(git(cwd, "status", "--porcelain").split(/\r?\n/)).toEqual(["MM tracked.txt", "?? scratch.txt"]);
			expect(git(cwd, "show", ":tracked.txt")).toBe(`${label} staged`);
			expect(await Bun.file(path.join(cwd, "tracked.txt")).text()).toBe(`${label} unstaged\n`);
			expect(await Bun.file(path.join(cwd, "scratch.txt")).text()).toBe(`${label} untracked\n`);
		}
	});

	it("keeps a worktree with an unrecorded creator when a session reuses it from a subdirectory", async () => {
		const wt = await create();
		const cwd = path.join(wt.path, "nested");
		await fs.mkdir(cwd);
		const settings = Settings.isolated(NO_OVNFS);

		const other = await createSessionWorktree(cwd, settings, branch, { session: "session-a" });
		expect(other.path).toBe(cwd);
		await expect(removeSessionWorktree(wt, false)).rejects.toThrow("another session reused it");
		expect(await exists(wt.path)).toBe(true);
	});

	it("keeps a worktree owned when the same session reuses it from inside the checkout", async () => {
		const settings = Settings.isolated(NO_OVNFS);
		const wt = await createSessionWorktree(repo, settings, branch, { session: "session-a" });

		const again = await createSessionWorktree(wt.path, settings, branch, { session: "session-a" });
		expect(again).toMatchObject({ path: wt.path, created: false });

		// Exit cleanup must still remove it: a second `/wt` may not hand it to "another session".
		await removeSessionWorktree(wt, false);
		expect(await exists(wt.path)).toBe(false);
	});

	it("marks a worktree another session reached as shared", async () => {
		const settings = Settings.isolated(NO_OVNFS);
		const wt = await createSessionWorktree(repo, settings, branch, { session: "session-a" });

		const other = await createSessionWorktree(wt.path, settings, branch, { session: "session-b" });
		expect(other).toMatchObject({ path: wt.path, created: false });
		await expect(removeSessionWorktree(wt, false)).rejects.toThrow("another session reused it");
		expect(await exists(wt.path)).toBe(true);
	});

	it("keeps a clean worktree another session rebuilt at the same path", async () => {
		const settings = Settings.isolated(NO_OVNFS);
		const first = await createSessionWorktree(repo, settings, branch, { session: "session-a" });
		// Free the path while the old session still holds its exit entry, then let
		// another session rebuild the same branch checkout there from the same commit.
		git(repo, "worktree", "remove", "--force", first.path);
		const rebuilt = await createSessionWorktree(repo, settings, branch, { session: "session-b" });
		expect(rebuilt).toMatchObject({ path: first.path, created: true });
		// Same commit and a clean status give the same fingerprint, so the exit
		// fingerprint guard cannot tell the rebuilt checkout apart.
		expect(rebuilt.baseCommit).toBe(first.baseCommit);
		expect(await inspectSessionWorktree(rebuilt)).toEqual(clean);

		const warnings: string[] = [];
		expect(
			await planWorktreeExit(
				[first],
				"force",
				async () => true,
				message => warnings.push(message),
			),
		).toEqual([]);
		expect(warnings).toEqual([`Kept worktree ${shortenPath(first.path)}: another session created it.`]);
		await expect(removeSessionWorktree(first, false)).rejects.toThrow("another session created it");
		expect(await exists(rebuilt.path)).toBe(true);
		expect(branchSha(repo, branch)).toBe(rebuilt.baseCommit);

		const reused = await createSessionWorktree(repo, settings, branch, { session: "session-a" });
		expect(reused).toMatchObject({ path: rebuilt.path, created: false });
		await Bun.write(path.join(rebuilt.path, "unsaved.txt"), "Keep my changes\n");
		const cleanupWarnings: string[] = [];
		const plan = await planWorktreeExit(
			[rebuilt],
			"force",
			async () => true,
			message => cleanupWarnings.push(message),
		);
		expect(plan).toEqual([]);
		expect(cleanupWarnings).toEqual([`Kept worktree ${shortenPath(rebuilt.path)}: another session reused it.`]);
		await expect(removeSessionWorktree(rebuilt, false)).rejects.toThrow("another session reused it");
		expect(await Bun.file(path.join(rebuilt.path, "unsaved.txt")).text()).toBe("Keep my changes\n");
	});

	it("lists and clears valid worktrees despite an incomplete Git registration", async () => {
		const healthy = await create();
		const broken = await createSessionWorktree(
			repo,
			Settings.isolated({ ...NO_OVNFS, "worktree.base": path.join(root, "wt") }),
			"wt/broken",
		);
		await Bun.write(path.join(broken.path, "unsaved.txt"), "Keep\n");
		await fs.rm(path.join(vcs.requireGit(broken.path).info().gitDir, "HEAD"));
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnings = vi.spyOn(console, "error").mockImplementation(() => {});

		await listWorktrees({ cwd: repo, json: true });
		expect(JSON.parse(output.mock.calls.at(-1)![0])).toEqual([expect.objectContaining({ path: healthy.path })]);
		expect(warnings).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(broken.path)));

		await clearWorktrees({ cwd: repo, all: true, json: true, dryRun: true });
		expect(JSON.parse(output.mock.calls.at(-1)![0])).toEqual({ wouldRemove: [healthy.path] });
		expect(await exists(healthy.path)).toBe(true);
		expect(await clearWorktrees({ cwd: repo, all: true, json: true, dryRun: false })).toEqual({
			removed: 1,
			failed: 0,
		});
		expect(await exists(healthy.path)).toBe(false);
		expect(await Bun.file(path.join(broken.path, "unsaved.txt")).text()).toBe("Keep\n");
	});

	it("lists an adjacent owned checkout whose Git back-pointer is relative to its registration", async () => {
		const wt = await create();
		const dotgit = path.join(wt.path, ".git");
		const { gitDir } = vcs.requireGit(wt.path).info();
		await Bun.write(path.join(gitDir, "gitdir"), `${path.relative(gitDir, dotgit).replaceAll("\\", "/")}\n`);
		await Bun.write(dotgit, `gitdir: ${path.relative(wt.path, gitDir).replaceAll("\\", "/")}\n`);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});

		await listWorktrees({ cwd: repo, json: true });
		expect(JSON.parse(output.mock.calls.at(-1)![0])).toEqual([expect.objectContaining({ path: wt.path })]);

		await clearWorktrees({ cwd: repo, all: true, json: true, dryRun: true });
		expect(JSON.parse(output.mock.calls.at(-1)![0])).toEqual({ wouldRemove: [wt.path] });
		expect(await exists(wt.path)).toBe(true);
	});

	it.each(["OMP_WORKTREE_DIR", "worktree.base"] as const)(
		"clear --all keeps a shared checkout under %s",
		async placement => {
			const base = path.join(root, "wt");
			if (placement === "OMP_WORKTREE_DIR") process.env.OMP_WORKTREE_DIR = base;
			const settings = Settings.isolated(
				placement === "worktree.base" ? { ...NO_OVNFS, "worktree.base": base } : NO_OVNFS,
			);
			const wt = await createSessionWorktree(repo, settings, branch, { session: "session-a" });
			expect(path.dirname(wt.path)).toBe(base);

			await Bun.write(path.join(wt.path, "tracked.txt"), "staged edit\n");
			git(wt.path, "add", "tracked.txt");
			await Bun.write(path.join(wt.path, "tracked.txt"), "unstaged edit\n");
			await Bun.write(path.join(wt.path, "scratch.txt"), "untracked work\n");

			const listed = (await managedGitWorktrees(repo)).find(entry => entry.path === wt.path);
			if (!listed) throw new Error("owned checkout missing from managed worktrees");
			const reused = await createSessionWorktree(repo, settings, branch, { session: "session-b" });
			expect(reused).toMatchObject({ path: wt.path, created: false });
			await expect(listed.remove()).rejects.toThrow("is shared");

			const ordinary = path.join(base, "ordinary");
			git(
				repo,
				"-c",
				`core.hooksPath=${path.join(root, "no-hooks")}`,
				"worktree",
				"add",
				"-q",
				"--detach",
				ordinary,
			);
			vi.spyOn(console, "log").mockImplementation(() => {});
			expect(await clearWorktrees({ all: true, json: true, dryRun: false, cwd: repo })).toEqual({
				removed: 1,
				failed: 0,
			});
			expect(await exists(ordinary)).toBe(false);
			expect(worktreePaths(repo)).toContain(wt.path);
			expect(git(wt.path, "show", ":tracked.txt")).toBe("staged edit");
			expect(await Bun.file(path.join(wt.path, "tracked.txt")).text()).toBe("unstaged edit\n");
			expect(await Bun.file(path.join(wt.path, "scratch.txt")).text()).toBe("untracked work\n");
		},
	);

	async function makeRebaseConflict(target: string) {
		for (const [cwd, text] of [
			[repo, "main\n"],
			[target, "feature\n"],
		] as const) {
			await Bun.write(path.join(cwd, "tracked.txt"), text);
			git(cwd, "add", "tracked.txt");
			git(cwd, "commit", "-qm", text.trim());
		}
	}

	it.each(["--merge", "--apply"])("refuses to check out a branch during a paused rebase (%s)", async backend => {
		const target = await create();
		await makeRebaseConflict(target.path);
		expect(() => git(target.path, "rebase", backend, "main")).toThrow("failed:");
		const before = worktreePaths(repo);
		const conflict = git(target.path, "status", "--porcelain");
		expect(conflict).toBe("UU tracked.txt");

		await expect(create()).rejects.toThrow("finish or abort the rebase first");
		expect(worktreePaths(repo)).toEqual(before);
		expect(git(target.path, "status", "--porcelain")).toBe(conflict);

		git(target.path, "rebase", "--abort");
		expect(await create()).toMatchObject({ path: target.path, created: false });
	});

	it("refuses to check out a branch queued for update by a paused rebase", async () => {
		const target = await create();
		await makeRebaseConflict(target.path);
		git(target.path, "branch", "topic");
		const oldTip = git(repo, "rev-parse", "topic");
		await commitFile(target.path, "later.txt");
		expect(() => git(target.path, "rebase", "--merge", "--update-refs", "main")).toThrow("failed:");
		const before = worktreePaths(repo);

		await expect(create("topic")).rejects.toThrow("will be updated by a rebase");
		expect(worktreePaths(repo)).toEqual(before);

		await Bun.write(path.join(target.path, "tracked.txt"), "resolved\n");
		git(target.path, "add", "tracked.txt");
		git(target.path, "-c", "core.editor=true", "rebase", "--continue");
		const newTip = git(repo, "rev-parse", "topic");
		expect(newTip).not.toBe(oldTip);
		const checkout = await create("topic");
		expect(checkout).toMatchObject({ baseCommit: newTip, created: true, createdBranch: false });
		expect(git(checkout.path, "status", "--porcelain")).toBe("");
	});

	it("checks out a bare repository's default branch from a linked worktree", async () => {
		const bare = path.join(root, "bare.git");
		const tip = git(repo, "rev-parse", "HEAD");
		git(repo, "clone", "-q", "--bare", ".", bare);
		const source = path.join(root, "linked");
		git(bare, "-c", `core.hooksPath=${path.join(root, "no-hooks")}`, "worktree", "add", "-qb", "feature", source);
		await commitFile(source, "feature.txt");
		const settings = Settings.isolated(NO_OVNFS);

		const target = await createSessionWorktree(source, settings, "main");
		expect(target).toMatchObject({ baseCommit: tip, created: true, createdBranch: false });
		expect(git(target.path, "symbolic-ref", "--short", "HEAD")).toBe("main");
		expect(await exists(path.join(target.path, "feature.txt"))).toBe(false);
		expect(await createSessionWorktree(source, settings, "main")).toMatchObject({
			path: target.path,
			created: false,
		});
	});

	it("summarizes a branch-tip worktree differently from a clean-HEAD one", async () => {
		git(repo, "branch", "wt/existing");
		const existing = await createSessionWorktree(repo, Settings.isolated(NO_OVNFS), "wt/existing");
		expect(existing.createdBranch).toBe(false);
		expect(formatSessionWorktreeSummary(existing)).toContain("started from the branch tip");
		expect(formatSessionWorktreeSummary(existing)).not.toContain("clean HEAD");

		const fresh = await create("wt/fresh");
		expect(formatSessionWorktreeSummary(fresh)).toContain("started from clean HEAD");
	});

	it("plans newest first and removes from inside the newest worktree", async () => {
		const older = await create("wt/older");
		const newer = await create("wt/newer");
		const exitPlan = await plan([older, newer], "remove");
		expect(exitPlan.map(p => p.worktree.branch)).toEqual(["wt/newer", "wt/older"]);
		process.chdir(newer.path);
		expect(await removeExitWorktrees(exitPlan)).toEqual([
			`Removed worktree ${shortenPath(newer.path)}. Resuming opens in the directory you launch omp from.`,
		]);
		expect(await fs.realpath(process.cwd())).toBe(repo);
		expect(worktreePaths(repo)).toEqual([repo]);
		expect(branchSha(repo, "wt/newer")).toBeNull();
		expect(branchSha(repo, "wt/older")).toBeNull();
	});

	it.each([
		{ policy: "remove", dirty: false },
		{ policy: "ask", dirty: true },
	] as const)("keeps late worktree edits after planning with $policy", async ({ policy, dirty }) => {
		const wt = await create();
		const edited = path.join(wt.path, "late.txt");
		if (dirty) await Bun.write(edited, "before the prompt\n");
		const confirm = vi.fn(async () => true);
		const exitPlan = await plan([wt], policy, confirm);
		expect(confirm).toHaveBeenCalledTimes(dirty ? 1 : 0);

		await Bun.write(edited, "written during teardown\n");
		expect(await removeExitWorktrees(exitPlan)).toEqual([
			expect.stringContaining("changed while the session was closing"),
		]);
		expect(await Bun.file(edited).text()).toBe("written during teardown\n");
	});

	it("removes a confirmed dirty worktree, keeps a moved branch, and names it in the resume note", async () => {
		const wt = await create();
		const tip = await commitFile(wt.path, "work.txt");
		await Bun.write(path.join(wt.path, "dirty.txt"), "d\n");
		const exitPlan = await plan([wt], "ask", async () => true);
		process.chdir(wt.path);
		expect(await removeExitWorktrees(exitPlan)).toEqual([
			`Removed worktree ${shortenPath(wt.path)}. Resuming opens in the directory you launch omp from; its commits are on branch ${branch}.`,
		]);
		expect(await exists(wt.path)).toBe(false);
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("keeps an exit-planned worktree after another session reuses it", async () => {
		const settings = Settings.isolated(NO_OVNFS);
		const wt = await createSessionWorktree(repo, settings, branch, { session: "closing-session" });
		const exitPlan = await plan([wt], "force");
		expect(exitPlan).toHaveLength(1);

		const reused = await createSessionWorktree(repo, settings, branch, { session: "other-session" });
		expect(reused).toMatchObject({ path: wt.path, created: false });
		const draft = path.join(wt.path, "draft.txt");
		await Bun.write(draft, "work from the other session\n");

		expect(await removeExitWorktrees(exitPlan)).toEqual([expect.stringContaining("another session reused it")]);
		expect(await Bun.file(draft).text()).toBe("work from the other session\n");
		expect(branchSha(repo, branch)).toBe(wt.baseCommit);
	});

	it("force-removes a dirty worktree without prompting, even after late edits, and keeps a moved branch", async () => {
		const wt = await create();
		const tip = await commitFile(wt.path, "work.txt");
		await Bun.write(path.join(wt.path, "dirty.txt"), "d\n");
		const exitPlan = await plan([wt], "force");
		await Bun.write(path.join(wt.path, "dirty.txt"), "written during teardown\n");
		expect(await removeExitWorktrees(exitPlan)).toEqual([]);
		expect(await exists(wt.path)).toBe(false);
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("keeps the branch and reports, not throws, on exit when git cannot remove the worktree", async () => {
		const wt = await create();
		const exitPlan = await plan([wt], "remove");
		await fs.rm(wt.path, { recursive: true, force: true });
		git(repo, "worktree", "prune");
		await expect(removeSessionWorktree(wt, false)).rejects.toThrow(`branch '${branch}' was kept`);
		const messages = await removeExitWorktrees(exitPlan);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toStartWith(`Kept worktree ${shortenPath(wt.path)}:`);
		expect(messages[0]).toContain(`branch '${branch}' was kept`);
		expect(branchSha(repo, branch)).toBe(wt.baseCommit);
	});

	it.skipIf(process.platform === "win32")(
		"runs post-checkout in the new worktree with git's new-worktree arguments before the rescan",
		async () => {
			await installHook(repo, 'printf "%s\\n" "$PWD" "$1" "$2" "$3" > .hook-ran');
			const wt = await create();
			let seenByRescan = "";
			const { warnings } = await runHook(wt, async () => {
				seenByRescan = await Bun.file(path.join(wt.path, ".hook-ran")).text();
			});
			expect(warnings).toEqual([]);
			expect(seenByRescan.trim().split("\n")).toEqual([
				wt.path,
				"0".repeat(wt.baseCommit.length),
				wt.baseCommit,
				"1",
			]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps the worktree and reports a failing hook as one clean, bounded warning",
		async () => {
			await installHook(repo, "printf 'copying files\\n\\033[31mcp:\\tcannot stat %0200d\\033[0m\\n' 0 >&2; exit 1");
			const wt = await create();
			const { warnings, rescans } = await runHook(wt);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toStartWith("Worktree created, but post-checkout hook exited with 1: cp:");
			expect(warnings[0]).toContain("cannot stat");
			expect(warnings[0]).not.toMatch(/[\x00-\x1f\x7f]/);
			expect(Bun.stringWidth(warnings[0])).toBeLessThanOrEqual(TRUNCATE_LENGTHS.LONG);
			expect(rescans).toBe(1);
			expect(worktreePaths(repo)).toContain(wt.path);
		},
	);

	it("reports a rescan that throws as a warning", async () => {
		await installHook(repo, "exit 0");
		const { warnings } = await runHook(await create(), async () => {
			throw new Error("bad skill file");
		});
		expect(warnings).toEqual(["Worktree created, but skill and command rescan failed: bad skill file"]);
	});

	it("does not rescan a session that ended while the hook ran", async () => {
		const wt = await create();
		let ended = false;
		vi.spyOn(vcs, "runPostCheckoutHook").mockImplementation(async () => {
			ended = true;
			return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
		});
		expect((await runHook(wt, undefined, () => ended)).rescans).toBe(0);
	});

	it("reports a hook that could not be started and still rescans", async () => {
		const wt = await create();
		await fs.rm(wt.path, { recursive: true, force: true });
		const { warnings, rescans } = await runHook(wt);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toStartWith("Worktree created, but post-checkout hook could not run: ");
		expect(rescans).toBe(1);
	});

	it.skipIf(process.platform === "win32")("runs nothing and reports nothing when no git is found", async () => {
		await installHook(repo, "touch .hook-ran");
		const wt = await create();
		vi.spyOn(piUtils, "$which").mockReturnValue(null);
		expect(await runHook(wt)).toEqual({ warnings: [], rescans: 0 });
		expect(await exists(path.join(wt.path, ".hook-ran"))).toBe(false);
	});
});

describe("session worktree helpers (ovnfs checkout)", () => {
	let root: string;
	let repo: string;
	let mount: string;
	let settings: Settings;
	let savedEnv: string | undefined;
	let checkouts: Map<string, { name: string; path: string; source: string; created: string }>;
	const branch = "wt/test-session";

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-ovnfs-")));
		repo = path.join(root, "repo");
		mount = path.join(root, "mnt");
		await fs.mkdir(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "core.autocrlf", "false");
		await Bun.write(path.join(repo, "tracked.txt"), "base\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");
		const command = path.join(root, "ovnfs");
		await Bun.write(command, "#!/bin/sh\n");
		// Windows resolves executables through PATHEXT, so `$which` needs a runnable companion for the stand-in.
		if (process.platform === "win32") await Bun.write(`${command}.cmd`, "@exit /b 0\r\n");
		await fs.chmod(command, 0o755);
		settings = Settings.isolated({ "ovnfs.path": command });
		savedEnv = process.env.OMP_WORKTREE_DIR;
		process.env.OMP_WORKTREE_DIR = path.join(root, "wt");
		checkouts = new Map();
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: path.join(root, "ovnfs.sock") });
		vi.spyOn(daemon, "runningDaemon").mockResolvedValue({ socket: path.join(root, "ovnfs.sock") });
		vi.spyOn(client, "socketFeatures").mockResolvedValue(new Set(["rm.keep_commits"]));
		// A daemon whose checkouts are plain copies of the folder with their own git dir, as ovnfs serves them.
		vi.spyOn(client, "callSocket").mockImplementation(
			async <T>(_socket: string, op: string, args: object): Promise<T> => {
				const request = args as { dir?: string; name?: string; rev?: string; checkout?: string };
				if (op === "ls") return { checkouts: [...checkouts.values()] } as T;
				const target = path.join(mount, request.name ?? request.checkout ?? "");
				if (op === "new" && request.dir && request.name) {
					if (await exists(target)) throw new client.OvnfsError("exists", `checkout ${request.name} exists`);
					await fs.cp(request.dir, target, { recursive: true });
					if (request.rev) {
						git(target, "checkout", "-q", "-f", "--detach", request.rev);
						git(target, "clean", "-fdq");
					}
					const checkout = { name: request.name, path: target, source: request.dir, created: crypto.randomUUID() };
					checkouts.set(request.name, checkout);
					return { checkout } as T;
				}
				if (op === "rm" && request.checkout) {
					if (!(await exists(target))) throw new client.OvnfsError("not_found", `no checkout ${request.checkout}`);
					await fs.rm(target, { recursive: true, force: true });
					checkouts.delete(request.checkout);
					return {} as T;
				}
				throw new Error(`unexpected ovnfs op ${op}`);
			},
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		await fs.rm(root, { recursive: true, force: true });
	});

	it("opens a checkout on the new branch, leaves the source repo without it, and removes it clean", async () => {
		await Bun.write(path.join(repo, "tracked.txt"), "edited\n");
		const wt = await createSessionWorktree(repo, settings, branch);
		expect(await Bun.file(path.join(wt.path, "tracked.txt")).text()).toBe("base\n");
		expect(await Bun.file(path.join(repo, "tracked.txt")).text()).toBe("edited\n");
		expect(git(wt.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
		expect(branchSha(repo, branch)).toBeNull();
		expect(await inspectSessionWorktree(wt)).toEqual(clean);

		await removeSessionWorktree(wt, false);
		expect(await exists(wt.path)).toBe(false);
		expect(branchSha(repo, branch)).toBeNull();
	});

	it("copies a moved checkout's branch into the source repo before removing it", async () => {
		const wt = await createSessionWorktree(repo, settings, branch);
		const tip = await commitFile(wt.path, "work.txt");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, moved: true });

		await removeSessionWorktree(wt, true);
		expect(await exists(wt.path)).toBe(false);
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("keeps both branches when publishing a moved checkout would overwrite a divergent source branch", async () => {
		const wt = await createSessionWorktree(repo, settings, branch);
		await commitFile(wt.path, "checkout.txt");
		await commitFile(repo, "source.txt");
		git(repo, "branch", branch);
		const sourceTip = branchSha(repo, branch);
		const checkoutTip = branchSha(wt.path, branch);

		await expect(removeSessionWorktree(wt, true)).rejects.toThrow();
		expect(branchSha(repo, branch)).toBe(sourceTip);
		expect(branchSha(wt.path, branch)).toBe(checkoutTip);
	});

	it("keeps a checkout whose daemon cannot start instead of treating it as deleted", async () => {
		const wt = await createSessionWorktree(repo, settings, branch);
		vi.spyOn(daemon, "startDaemon").mockRejectedValue(new Error("ovnfs start failed"));
		const warnings: string[] = [];
		const plan = await planWorktreeExit(
			[wt],
			"force",
			async () => true,
			message => warnings.push(message),
		);
		expect(plan).toEqual([]);
		expect(warnings).toEqual(["ovnfs start failed"]);
		expect(await exists(wt.path)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("runs post-checkout in an ovnfs checkout, then rescans", async () => {
		await installHook(repo, 'printf "%s\\n" "$PWD" "$1" "$2" "$3" > .hook-ran');
		const wt = await createSessionWorktree(repo, settings, branch);
		let seenByRescan = "";
		const { warnings } = await runHook(wt, async () => {
			seenByRescan = await Bun.file(path.join(wt.path, ".hook-ran")).text();
		});
		expect(warnings).toEqual([]);
		expect(seenByRescan.trim().split("\n")).toEqual([wt.path, "0".repeat(wt.baseCommit.length), wt.baseCommit, "1"]);
		expect(await exists(path.join(repo, ".hook-ran"))).toBe(false);
	});

	it("lists mixed worktrees, clears through their owners, and resumes a removed ovnfs session", async () => {
		const wt = await createSessionWorktree(repo, settings, branch);
		const native = await createSessionWorktree(
			repo,
			Settings.isolated({ "isolation.backend": "rcopy", "ovnfs.path": "/not-found/ovnfs" }),
			"wt/git",
		);
		const sessionsRoot = path.join(root, "sessions");
		const sourceDir = sessionDirForCwd(repo, sessionsRoot);
		const checkoutDir = sessionDirForCwd(wt.path, sessionsRoot);
		const session = SessionManager.create(wt.path, checkoutDir);
		session.appendMessage({ role: "user", content: "working in ovnfs", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.setSessionName("ovnfs work", "user");
		await session.flush();
		const id = session.getSessionId();
		await session.close();
		const findSession = async () => {
			const listing = await SessionManager.listForPicker(repo, sourceDir, undefined, "repo", settings);
			return (await listing.complete).find(row => row.id === id);
		};
		expect((await findSession())?.cwd).toBe(wt.path);
		expect(await canAutoCreateWorktree(wt.path, settings)).toBe(false);

		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		await listWorktrees({ json: true });
		const listed = JSON.parse(output.mock.calls.at(-1)?.[0]);
		expect(listed).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: wt.path, kind: "ovnfs" }),
				expect.objectContaining({ path: native.path, kind: "pr-checkout" }),
			]),
		);
		expect(await clearWorktrees({ all: true, json: true, dryRun: true })).toEqual({ removed: 0, failed: 0 });
		expect(await exists(wt.path)).toBe(true);
		expect(await clearWorktrees({ all: true, json: true, dryRun: false })).toEqual({ removed: 2, failed: 0 });
		expect(await exists(wt.path)).toBe(false);
		expect(await exists(native.path)).toBe(false);

		vi.spyOn(daemon, "runningDaemon").mockResolvedValue(undefined);
		const removed = await findSession();
		if (!removed) throw new Error("removed checkout session disappeared from its source picker");
		expect(await SessionManager.isStrandedIn(removed, repo, sourceDir, settings)).toBe(true);
	});
});
