import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import {
	ISOLATION_OWNER_FILE,
	RETAINED_BACKEND_FILE,
	writeIsolationOwner,
	writeRetainedBackend,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { managedGitWorktrees, sessionWorktreeMarker } from "@oh-my-pi/pi-coding-agent/worktree/git-managed";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";

// #6761: `omp worktree clear` (no `--all`) deletes only task-isolation sandboxes whose owner is gone;
// a live owner's sandbox holds a running subagent's uncaptured work.
describe("worktree clear task-isolation ownership", () => {
	let base: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(base);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(base, { recursive: true, force: true });
	});

	async function makeSandbox(name: string): Promise<string> {
		const dir = path.join(base, name);
		await fs.mkdir(path.join(dir, "m"), { recursive: true });
		await Bun.write(path.join(dir, "m", "work.txt"), "uncaptured\n");
		return dir;
	}

	/** A sandbox whose owner marker names a spawned-and-reaped pid, so `kill(pid, 0)` reports ESRCH. */
	async function deadOwnedSandbox(name: string): Promise<string> {
		const dir = await makeSandbox(name);
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		await Bun.write(path.join(dir, ISOLATION_OWNER_FILE), JSON.stringify({ pid: proc.pid, id: name }));
		return dir;
	}

	const clear = () => clearWorktrees({ all: false, dryRun: false, json: true });
	const exists = (p: string): Promise<boolean> =>
		fs.stat(p).then(
			() => true,
			() => false,
		);

	it("keeps live-owned sandboxes and reclaims dead/markerless/corrupt ones", async () => {
		const live = await makeSandbox("tlive0001");
		await writeIsolationOwner(live, "live0001"); // marker names this test process
		const dead = await deadOwnedSandbox("tdead0002");
		const orphan = await makeSandbox("tnone0003"); // no marker at all (crashed pre-marker run)
		const orphanCheckout = path.join(base, "pr-orphan");
		await fs.mkdir(orphanCheckout);
		await Bun.write(path.join(orphanCheckout, ".git"), "gitdir: ../missing-repo/.git/worktrees/pr-orphan\n");
		const corrupt = await makeSandbox("tbad00004");
		await Bun.write(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");
		// Setup race: the live-owner marker is written before the backend materialises `m`.
		const pending = path.join(base, "tpend0005");
		await fs.mkdir(pending, { recursive: true });
		await writeIsolationOwner(pending, "pend0005");
		// Recycled pid: reassigned to this live process, but the recorded start-time token differs.
		const recycled = await makeSandbox("trecyc06");
		await Bun.write(
			path.join(recycled, ISOLATION_OWNER_FILE),
			JSON.stringify({ pid: process.pid, id: "recyc06", startToken: "not-the-current-token" }),
		);

		await clear();

		expect(await Bun.file(path.join(live, "m", "work.txt")).exists()).toBe(true);
		expect(await Promise.all([dead, orphan, corrupt, pending].map(exists))).toEqual([false, false, false, true]);
		expect(await exists(orphanCheckout)).toBe(false);
		// Windows has neither /proc start times nor `ps`, so the recycled pid is conservatively kept.
		expect(await exists(recycled)).toBe(process.platform === "win32");
	});

	it.each([
		{
			name: "unmounts a retained mounting-backend workspace before removal",
			sidecar: "overlay",
			stop: "ok",
			stopped: true,
			kept: false,
		},
		{
			name: "removes a sandbox without a retained-mount sidecar without unmounting",
			sidecar: "none",
			stop: "ok",
			stopped: false,
			kept: false,
		},
		{
			name: "keeps the workspace when its retained mount cannot stop",
			sidecar: "overlay",
			stop: "fail",
			stopped: true,
			kept: true,
		},
		{
			name: "keeps a workspace whose retained-mount metadata is unreadable",
			sidecar: "corrupt",
			stop: "ok",
			stopped: false,
			kept: true,
		},
	] as const)("$name", async ({ sidecar, stop, stopped, kept }) => {
		const retained = await deadOwnedSandbox("tret0007");
		if (sidecar === "overlay") await writeRetainedBackend(retained, natives.IsoBackendKind.Overlayfs);
		if (sidecar === "corrupt") await Bun.write(path.join(retained, RETAINED_BACKEND_FILE), "{ not json");
		const isoStopSpy = vi.spyOn(natives, "isoStop");
		if (stop === "ok") isoStopSpy.mockResolvedValue(undefined);
		else isoStopSpy.mockRejectedValue(new Error("umount EBUSY"));

		const { failed } = await clear();

		if (stopped) expect(isoStopSpy).toHaveBeenCalledWith(natives.IsoBackendKind.Overlayfs, path.join(retained, "m"));
		else expect(isoStopSpy).not.toHaveBeenCalled();
		if (stop === "fail") expect(failed).toBe(1);
		expect(await Bun.file(path.join(retained, "m", "work.txt")).exists()).toBe(kept);
		expect(await exists(retained)).toBe(kept);
	});

	// A linked worktree whose admin HEAD is unreadable cannot have its ownership
	// verified. `clear --all` must name the checkout left in place and give
	// non-destructive repair guidance, never delete a checkout with user changes.
	it("clear --all warns about a damaged registration and leaves it in place", async () => {
		const repo = path.join(base, "repo");
		await fs.mkdir(repo, { recursive: true });
		await Bun.$`git init -q -b main`.cwd(repo).quiet();
		await Bun.$`git config core.autocrlf false`.cwd(repo).quiet();
		await Bun.$`git -c user.email=t@e -c user.name=T commit -q --allow-empty -m init`.cwd(repo).quiet();

		const admin = path.join(repo, ".git", "worktrees", "broken");
		const checkout = path.join(repo, "broken-checkout");
		await fs.mkdir(admin, { recursive: true });
		await fs.mkdir(checkout, { recursive: true });
		await Bun.write(path.join(admin, "gitdir"), path.join(checkout, ".git") + "\n");
		await Bun.write(path.join(checkout, ".git"), `gitdir: ${path.relative(checkout, admin)}\n`);
		await Bun.write(path.join(checkout, "keep.txt"), "do not lose this\n");

		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await clearWorktrees({ all: true, dryRun: false, json: true, cwd: repo });

		expect(result).toEqual({ removed: 0, failed: 0 });
		const warnings = errSpy.mock.calls.map(call => String(call[0])).join("\n");
		expect(warnings).toContain("broken-checkout");
		expect(warnings).toContain("left in place, not removed");
		expect(warnings).toContain("worktree list");
		expect(warnings).toContain("worktree prune");
		expect(warnings).not.toContain("--force");
		await expect(Bun.file(path.join(checkout, "keep.txt")).text()).resolves.toBe("do not lose this\n");
	});
});

// Git links a checkout back with a relative gitdir under `worktree.useRelativePaths`. Resolved against the
// process cwd instead of the checkout, a live PR checkout looked untracked and `clear` deleted it.
describe("worktree clear PR checkouts", () => {
	let root: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-pr-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** A PR checkout whose `.git` file links back to `repo` relatively; `tracked` keeps its admin dir. */
	async function relativeCheckout(name: string, tracked: boolean): Promise<string> {
		const adminDir = path.join(root, "repo", ".git", "worktrees", name);
		if (tracked) await Bun.write(path.join(adminDir, "HEAD"), `ref: refs/heads/${name}\n`);
		const dir = path.join(root, "wt", name);
		await Bun.write(path.join(dir, ".git"), `gitdir: ${path.relative(dir, adminDir)}\n`);
		return dir;
	}

	it.each(["adjacent", "managed base"])("keeps a replacement checkout in the %s after scanning", async location => {
		const repo = path.join(root, "repo");
		const checkout = path.join(location === "adjacent" ? root : path.join(root, "wt"), "linked");
		await fs.mkdir(repo);
		await fs.mkdir(path.dirname(checkout), { recursive: true });
		await Bun.$`git init -q -b main`.cwd(repo).quiet();
		await Bun.$`git -c user.email=t@e -c user.name=T commit -q --allow-empty -m init`.cwd(repo).quiet();
		const createCheckout = async () => {
			await Bun.$`git worktree add --detach ${checkout}`.cwd(repo).quiet();
			await Bun.write(sessionWorktreeMarker(path.join(repo, ".git", "worktrees", "linked")), "owned");
		};
		await createCheckout();
		const [scanned] = await managedGitWorktrees(repo);

		// The old directory still exists, but Git has reused its administrative path.
		await fs.rename(checkout, path.join(root, "previous-checkout"));
		await Bun.$`git worktree prune --expire now`.cwd(repo).quiet();
		await createCheckout();
		const newFile = path.join(checkout, "keep.txt");
		await Bun.write(newFile, "new local work");

		await expect(scanned!.remove()).rejects.toThrow("changed since it was listed");
		expect(await Bun.file(newFile).text()).toBe("new local work");
	});

	it("keeps a tracked checkout with a relative gitdir and still clears an untracked one", async () => {
		const live = await relativeCheckout("pr-live", true);
		const stale = await relativeCheckout("pr-stale", false);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		expect(await Bun.file(path.join(live, ".git")).exists()).toBe(true);
		expect(await Bun.file(path.join(stale, ".git")).exists()).toBe(false);
	});
});
