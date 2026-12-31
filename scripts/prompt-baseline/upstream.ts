import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

export function git(root: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd: root,
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" },
	});
	if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
	return result.stdout.toString().trimEnd();
}

export function revisions(root: string, pending?: string): { upstream: string; fork: string } {
	const mergeHead = path.resolve(root, git(root, "rev-parse", "--git-path", "MERGE_HEAD"));
	if (git(root, "ls-files", "--unmerged")) throw new Error("请先解决合并冲突并暂存。");
	if (pending !== undefined) {
		if (!/^[a-f0-9]{40}$/.test(pending) || readFileSync(mergeHead, "utf8").trimEnd() !== pending) {
			throw new Error("上游目标必须与唯一的 MERGE_HEAD 一致。");
		}
	} else if (existsSync(mergeHead)) {
		throw new Error("请先完成合并，再检查或采集提示词基线。");
	} else if (
		git(root, "remote", "get-url", "upstream") !== "https://github.com/can1357/oh-my-pi.git" ||
		git(root, "rev-parse", "--symbolic-full-name", "upstream@{upstream}") !== "refs/remotes/upstream/main"
	) {
		throw new Error("Expected upstream to track can1357/oh-my-pi upstream/main.");
	}
	const fork = git(root, "rev-parse", "--verify", "HEAD");
	const log = git(
		root,
		"log",
		"--first-parent",
		"--merges",
		"--basic-regexp",
		"--grep=^sync(upstream):",
		"--no-notes",
		"--no-show-signature",
		"--format=%P%x09%s",
		fork,
		"--",
	);
	for (const line of log.split("\n")) {
		const separator = line.indexOf("\t");
		const subject = line.slice(separator + 1);
		if (!subject.startsWith("sync(upstream):")) continue;
		const parents = line.slice(0, separator).split(" ");
		const upstream = parents[1];
		if (parents.length !== 2 || !upstream || !subject.endsWith(` (can1357/oh-my-pi@${upstream})`)) {
			throw new Error(`Invalid upstream sync merge: ${subject}`);
		}
		if (pending !== undefined) {
			git(root, "merge-base", "--is-ancestor", upstream, pending);
			return { upstream: pending, fork };
		}
		git(root, "merge-base", "--is-ancestor", upstream, "refs/heads/upstream");
		git(root, "merge-base", "--is-ancestor", upstream, "refs/remotes/upstream/main");
		return { upstream, fork };
	}
	throw new Error("No completed first-parent upstream sync merge found.");
}

const registry = "https://registry.npmjs.org";

async function download(url: string): Promise<Response> {
	if (new URL(url).origin !== registry) throw new Error("Expected the official npm registry.");
	const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(90_000) });
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	return response;
}

export async function extractUpstream(root: string, dir: string, commit: string): Promise<string> {
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Expected a full upstream commit SHA.");
	const cwd = path.resolve(dir, "upstream");
	const archive = path.resolve(dir, "upstream.tar");
	await mkdir(cwd);
	git(root, "archive", "--format=tar", `--output=${archive}`, commit);
	// Interactive startup imports the generated export viewer and relay. Build those
	// from the pinned sources, without enabling dependency lifecycle scripts.
	for (const cmd of [
		["tar", "-xf", archive],
		[process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"],
		[process.execPath, "run", "gen:export-viewer"],
		[process.execPath, "run", "gen:relay-extension"],
	]) {
		const result = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
		if (!result.success) throw new Error(`Upstream preparation failed: ${cmd.join(" ")}`);
	}

	const natives = path.join(cwd, "packages", "natives");
	const { version } = await Bun.file(path.join(natives, "package.json")).json();
	const metadata = await download(`${registry}/@oh-my-pi%2fpi-natives-win32-x64/${encodeURIComponent(version)}`);
	const { dist } = (await metadata.json()) as { dist: { tarball: string; integrity: string } };
	const bytes = await (await download(dist.tarball)).bytes();
	if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== dist.integrity) {
		throw new Error(`Native package integrity mismatch for ${version}.`);
	}
	const tarball = path.join(dir, "native.tgz");
	await Bun.write(tarball, bytes);
	const result = Bun.spawnSync(["tar", "-xzf", tarball, "--strip-components=1", "package/pi_natives.win32-x64.node"], {
		cwd: path.join(natives, "native"),
		stderr: "inherit",
	});
	if (!result.success) throw new Error(`Failed to extract the Windows native binding for ${version}.`);
	return cwd;
}
