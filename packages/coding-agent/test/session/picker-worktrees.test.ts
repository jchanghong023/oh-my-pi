import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { setSessionPinned } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { createSessionWorktree } from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import { hashPath } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "../session-manager/helpers";

/**
 * `/wt` moves a session into a linked worktree's session directory. The
 * resume picker must keep that session reachable from the checkout it left
 * (and the reverse), without widening a subfolder's scope to the repo root,
 * and a session whose worktree was removed must resume from the checkout.
 */
describe("resume picker across git worktrees", () => {
	const dirs = useTempAgentDir("omp-picker-wt-");
	let state: SettingsTestState;
	let root: string;
	let repo: string;

	beforeEach(async () => {
		state = beginSettingsTest();
		root = fs.realpathSync(dirs.dir);
		// Host git config (signing, hooks) must not leak into the fixture repo; worktrees stay under the temp root.
		Object.assign(process.env, {
			GIT_CONFIG_GLOBAL: path.join(root, "empty.gitconfig"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			OMP_WORKTREE_DIR: path.join(root, "wt-base"),
		});
		repo = path.join(root, "repo");
		fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
		await $`git init -q && git commit -q --allow-empty -m init`.cwd(repo).quiet();
	});
	afterEach(() => restoreSettingsTestState(state));

	/** Creates, answers, and closes a session in `cwd`. */
	async function answeredSession(cwd: string, close = true): Promise<SessionManager> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `work in ${cwd}`, timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		if (close) await session.close();
		return session;
	}

	async function picker(cwd: string, worktreeScope?: "directory" | "repo") {
		return (await SessionManager.listForPicker(cwd, undefined, undefined, worktreeScope)).complete;
	}
	const pickerIds = async (cwd: string, worktreeScope?: "directory" | "repo") =>
		(await picker(cwd, worktreeScope)).map(s => s.id).sort();

	/** Runs `/wt`'s worktree creation and session move for a fresh session in `repo`. */
	async function sessionMovedByWt(branch: string): Promise<{ id: string; worktree: string }> {
		const session = await answeredSession(repo, false);
		const settings = Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" });
		const { path: worktree } = await createSessionWorktree(repo, settings, branch);
		await session.moveTo(worktree);
		await session.close();
		return { id: session.getSessionId(), worktree };
	}

	it("lists a worktree session from its checkout and vice versa, unless scoped to the directory", async () => {
		const moved = await sessionMovedByWt("wt/live");
		const stayed = (await answeredSession(repo)).getSessionId();
		const nested = (await answeredSession(path.join(repo, "pkg"))).getSessionId();

		const rootIds = [moved.id, stayed].sort();
		expect(await pickerIds(repo)).toEqual(rootIds);
		expect(await pickerIds(moved.worktree)).toEqual(rootIds);
		expect(await pickerIds(path.join(repo, "pkg"))).toEqual([nested]);
		expect(await pickerIds(repo, "directory")).toEqual([stayed]);
		expect(await pickerIds(moved.worktree, "directory")).toEqual([moved.id]);
		const all = await (await SessionManager.listAllForPicker()).complete;
		expect(all.map(s => s.id).sort()).toEqual([moved.id, stayed, nested].sort());
		// A live worktree is not removed: its session resumes in place.
		const listed = (await picker(repo)).find(s => s.id === moved.id)!;
		expect(await SessionManager.isStrandedIn(listed, repo)).toBe(false);
	});

	it("does not list a session in a numeric-named worktree subdirectory as a sibling worktree", async () => {
		const moved = await sessionMovedByWt("wt/live");
		const numericDir = path.join(moved.worktree, "2");
		fs.mkdirSync(numericDir, { recursive: true });
		const numeric = await answeredSession(numericDir);

		expect(await pickerIds(repo)).toEqual([moved.id]);
		expect(await pickerIds(moved.worktree)).toEqual([moved.id]);
		expect(await pickerIds(numericDir)).toEqual([numeric.getSessionId()]);
	});

	it("only lists and allows automatic relocation for the corresponding folder of a missing but registered worktree", async () => {
		delete process.env.OMP_WORKTREE_DIR;
		const { worktree } = await sessionMovedByWt("wt/gone");
		expect(path.dirname(worktree)).toBe(root);
		const target = path.join(repo, "packages", "api");
		const corresponding = path.join(worktree, "packages", "api");
		const foreign = path.join(worktree, "packages-api");
		for (const dir of [target, corresponding, foreign]) fs.mkdirSync(dir, { recursive: true });
		const matching = await answeredSession(corresponding);
		const colliding = await answeredSession(foreign);
		expect(path.dirname(colliding.getSessionFile()!)).toBe(path.dirname(matching.getSessionFile()!));
		fs.renameSync(worktree, path.join(root, "moved-worktree"));

		expect(await pickerIds(target)).toEqual([matching.getSessionId()]);
		expect(await SessionManager.isStrandedIn({ path: matching.getSessionFile()!, cwd: corresponding }, target)).toBe(
			true,
		);
		expect(await SessionManager.isStrandedIn({ path: colliding.getSessionFile()!, cwd: foreign }, target)).toBe(
			false,
		);
	});

	it("does not mix pinned independent clones into the project's resume picker", async () => {
		const moved = await sessionMovedByWt("wt/live");
		for (const [base, name] of [
			[path.join(root, "independent"), "copy"],
			[root, "neighbor"],
		] as const) {
			const clone = path.join(base, `${name}-${hashPath(repo)}`);
			fs.mkdirSync(base, { recursive: true });
			await $`git clone -q ${repo} ${clone}`.cwd(root).quiet();
			const foreign = await answeredSession(clone);
			await setSessionPinned(foreign.getSessionId(), true);
		}

		expect(await pickerIds(repo)).toEqual([moved.id]);
		expect(await pickerIds(repo, "directory")).toEqual([]);
		const clone = path.join(root, "wt-base", `independent-${hashPath(repo)}`);
		await $`git clone -q ${repo} ${clone}`.cwd(root).quiet();
		const foreign = await answeredSession(clone);
		fs.renameSync(clone, path.join(root, "moved-clone"));
		expect(await pickerIds(repo)).toEqual([moved.id]);
		const listed = (await SessionManager.listAll()).find(s => s.id === foreign.getSessionId())!;
		expect(await SessionManager.isStrandedIn(listed, repo)).toBe(false);
	});

	it("keeps pre-ownership transcripts in the configured managed base after pruning", async () => {
		const moved = await sessionMovedByWt("wt/legacy");
		const fresh = await answeredSession(moved.worktree);
		const file = fresh.getSessionFile()!;
		const legacy = fs.readFileSync(file, "utf8").replace(/,"worktreeOwner":"[^"]+"/, "");
		fs.writeFileSync(file, legacy);
		await $`git worktree remove --force ${moved.worktree} && git worktree prune`.cwd(repo).quiet();
		const listed = (await picker(repo)).find(s => s.id === fresh.getSessionId())!;
		expect(await SessionManager.isStrandedIn(listed, repo)).toBe(true);
	});

	it.each([
		{
			name: "a fresh session started directly in a since-pruned worktree",
			arrange: async () => {
				const moved = await sessionMovedByWt("wt/new");
				const fresh = await answeredSession(moved.worktree);
				await $`git worktree remove --force ${moved.worktree} && git worktree prune`.cwd(repo).quiet();
				delete process.env.OMP_WORKTREE_DIR;
				return { id: fresh.getSessionId(), recorded: moved.worktree, target: repo, keepsPath: false };
			},
		},
		{
			name: "a removed worktree's session listed and relocates it into the checkout",
			arrange: async () => {
				const moved = await sessionMovedByWt("wt/gone");
				// `omp worktree clear` removes and prunes: git no longer knows the worktree.
				await $`git worktree remove --force ${moved.worktree} && git worktree prune`.cwd(repo).quiet();
				return { id: moved.id, recorded: moved.worktree, target: repo, keepsPath: false };
			},
		},
		{
			name: "a session filed under this folder whose recorded folder was moved away and relocates it",
			arrange: async () => {
				const [before, after] = [path.join(root, "before"), path.join(root, "after")];
				fs.mkdirSync(before);
				const session = await answeredSession(before);
				// A project moved by hand along with its session bucket: headers keep the old path.
				const bucket = path.dirname(session.getSessionFile()!);
				fs.renameSync(before, after);
				fs.renameSync(bucket, sessionDirForCwd(after, path.dirname(bucket)));
				return { id: session.getSessionId(), recorded: before, target: after, keepsPath: true };
			},
		},
	])("keeps $name on resume", async ({ arrange }) => {
		const { id, recorded, target, keepsPath } = await arrange();
		const listed = (await picker(target)).find(s => s.id === id)!;
		expect(listed.cwd).toBe(recorded);
		expect(await SessionManager.isStrandedIn(listed, target)).toBe(true);

		await (await SessionManager.openRelocated(listed.path, listed.cwd, target)).close();
		const own = await SessionManager.list(target);
		expect(own.map(s => [s.id, s.cwd])).toEqual([[id, target]]);
		expect(own[0].path === listed.path).toBe(keepsPath);
		expect(fs.existsSync(listed.path)).toBe(keepsPath);
	});
});
