import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createNativeVcs, OpenWikiVcsUnsupportedError } from "./native-vcs.js";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
	temporaryDirectories.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(new TextDecoder().decode(result.stderr) || `git ${args.join(" ")} failed`);
	}
	return new TextDecoder().decode(result.stdout).trimEnd();
}

async function countObjects(root: string): Promise<number> {
	const objects = path.join(root, ".git", "objects");
	const entries = await readdir(objects, { withFileTypes: true });
	let count = 0;
	for (const entry of entries) {
		count += entry.isDirectory()
			? (await readdir(path.join(objects, entry.name))).length
			: 1;
	}
	return count;
}

async function repository(files: Record<string, string> = {}): Promise<string> {
	const root = await tempDir("openwiki-native-vcs-");
	git(root, "init", "-q", "-b", "main");
	for (const [key, value] of [
		["user.name", "OpenWiki Test"],
		["user.email", "openwiki@example.test"],
		["core.autocrlf", "false"],
		["commit.gpgsign", "false"],
	]) {
		git(root, "config", key, value);
	}
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(root, name);
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, content);
	}
	return root;
}

async function commit(root: string, message: string): Promise<void> {
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", message);
}

const vcs = createNativeVcs();

describe("OpenWiki native VCS adapter", () => {
	test("resolves a canonical worktree root, HEAD and commit readability from a subdirectory", async () => {
		const root = await repository({ "src/a.ts": "one\n" });
		await commit(root, "initial");
		const sha = git(root, "rev-parse", "HEAD");
		const nested = path.join(root, "src");

		expect(await vcs.repositoryRoot(nested)).toBe(path.resolve(root));
		expect(await vcs.head(nested)).toBe(sha);
		expect(await vcs.headSha(nested)).toBe(sha);
		expect(await vcs.readableCommit(root, sha)).toBe(true);
		expect(await vcs.readableCommit(root, "0".repeat(40))).toBe(false);
		expect(await vcs.readableCommit(root, sha.slice(0, 7))).toBe(false);
	});

	test("reports an unborn branch without inventing a commit id", async () => {
		const root = await repository();
		expect(await vcs.head(root)).toBe("unborn:refs/heads/main");
		expect(await vcs.headSha(root)).toBeUndefined();
		expect(await vcs.changedPaths(root)).toEqual([]);
	});

	test("lists tracked, untracked and porcelain status with repo-relative paths", async () => {
		const root = await repository({
			"tracked.txt": "one\n",
			"nested/other.txt": "two\n",
		});
		await commit(root, "initial");
		await writeFile(path.join(root, "tracked.txt"), "one\nchanged\n");
		await writeFile(path.join(root, "new.txt"), "new\n");
		await writeFile(path.join(root, "staged.txt"), "staged\n");
		git(root, "add", "staged.txt");

		const listed = await vcs.listPaths(root);
		expect(listed.tracked).toContain("tracked.txt");
		expect(listed.tracked).toContain("nested/other.txt");
		expect(listed.untracked).toContain("new.txt");
		expect(listed.status).toContainEqual({ code: " M", path: "tracked.txt" });
		expect(listed.status).toContainEqual({ code: "??", path: "new.txt" });
		expect(listed.status).toContainEqual({ code: "A ", path: "staged.txt" });
	});
	test("no-rename status keeps staged deletion and destination worktree status", async () => {
		const root = await repository({ "old.txt": "one\n" });
		await commit(root, "initial");
		git(root, "mv", "old.txt", "new.txt");
		await writeFile(path.join(root, "new.txt"), "two\n");

		const listed = await vcs.listPaths(root);
		expect(listed.status).toContainEqual({ code: "D ", path: "old.txt" });
		expect(listed.status).toContainEqual({ code: "AM", path: "new.txt" });
		const changed = await vcs.changedPaths(root);
		expect(changed).toContain("old.txt");
		expect(changed).toContain("new.txt");
	});

	test("includes conflicted paths even when native ls-files omits unmerged stages", async () => {
		const root = await repository({ "conflict.txt": "base\n" });
		await commit(root, "base");
		git(root, "checkout", "-q", "-b", "other");
		await writeFile(path.join(root, "conflict.txt"), "other\n");
		await commit(root, "other");
		git(root, "checkout", "-q", "main");
		await writeFile(path.join(root, "conflict.txt"), "main\n");
		await commit(root, "main");
		Bun.spawnSync(["git", "merge", "other"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});

		const listed = await vcs.listPaths(root);
		expect(listed.status).toContainEqual({ code: "UU", path: "conflict.txt" });
		expect(listed.tracked).toContain("conflict.txt");
		expect(await vcs.changedPaths(root)).toContain("conflict.txt");
	});

	test("changed paths combine history, worktree and untracked files but exclude the Wiki", async () => {
		const root = await repository({ "src/a.ts": "one\n" });
		await commit(root, "initial");
		const base = git(root, "rev-parse", "HEAD");
		await writeFile(path.join(root, "src/a.ts"), "two\n");

		await mkdir(path.join(root, "openwiki"), { recursive: true });
		await writeFile(path.join(root, "openwiki/generated.md"), "wiki\n");
		await commit(root, "change source and wiki");
		await writeFile(path.join(root, "staged.txt"), "staged\n");
		git(root, "add", "staged.txt");
		await writeFile(path.join(root, "loose.txt"), "loose\n");

		const changed = await vcs.changedPaths(root, base);
		expect(changed).toContain("src/a.ts");
		expect(changed).toContain("staged.txt");
		expect(changed).toContain("loose.txt");
		expect(changed.some((entry) => entry.startsWith("openwiki/"))).toBe(false);
		const committed = await vcs.committedPaths(root, base);
		expect(committed).toContain("openwiki/generated.md");
		expect(committed).toContain("src/a.ts");
		expect(committed).not.toContain("loose.txt");


		expect(await vcs.changedPaths(root)).toEqual(["loose.txt", "staged.txt"]);
	});
	test("changed paths does not hash unstaged worktree content into the object DB", async () => {
		const root = await repository({ "file.txt": "one\n" });
		await commit(root, "initial");
		await writeFile(path.join(root, "file.txt"), "two\n");
		const before = await countObjects(root);

		expect(await vcs.changedPaths(root)).toEqual(["file.txt"]);
		expect(await countObjects(root)).toBe(before);
	});

	test("commit context is newest first, skips Wiki-only commits and applies upstream truncation", async () => {
		const root = await repository({ "src/a.ts": "one\n" });
		await commit(root, "initial");
		const base = git(root, "rev-parse", "HEAD");
		await writeFile(path.join(root, "src/a.ts"), "two\n");
		await commit(root, "source change\n\nbody line 1\n\n\nbody line 2");
		await mkdir(path.join(root, "openwiki"), { recursive: true });
		await writeFile(path.join(root, "openwiki/page.md"), "generated\n");
		await commit(root, "wiki only");

		expect(await vcs.commitContext(root, "")).toEqual([]);
		const context = await vcs.commitContext(root, base);
		expect(context).toHaveLength(1);
		expect(context[0].subject).toBe("source change");
		expect(context[0].body).toBe("body line 1\n\nbody line 2");
		expect(context[0].sha).toBe(git(root, "rev-parse", "HEAD~1"));
	});

	test("commit context truncates long subjects and bodies like upstream", async () => {
		const root = await repository({ "src/a.ts": "one\n" });
		await commit(root, "initial");
		const base = git(root, "rev-parse", "HEAD");
		await writeFile(path.join(root, "src/a.ts"), "two\n");
		await commit(root, `${"S".repeat(220)}\n\n${"B".repeat(500)}`);

		const context = await vcs.commitContext(root, base);
		expect(context).toHaveLength(1);
		expect(context[0].subject).toBe(`${"S".repeat(200)}…`);
		expect(context[0].body).toBe(`${"B".repeat(400)}…`);
	});

	test("rejects a Git directory without a work tree with an explicit diagnostic", async () => {
		const root = await tempDir("openwiki-native-vcs-bare-");
		git(root, "init", "-q", "--bare", "-b", "main");
		await expect(vcs.repositoryRoot(root)).rejects.toBeInstanceOf(
			OpenWikiVcsUnsupportedError,
		);
	});
});
