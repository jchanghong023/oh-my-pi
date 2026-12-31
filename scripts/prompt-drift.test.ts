import { expect, test } from "bun:test";
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const agent = "packages/coding-agent";
const manifest = `${agent}/package.json`;
const tools = `${agent}/src/prompts/tools`;
const bash = `${tools}/bash.md`;
const grep = `${tools}/grep.md`;
const pi = `${agent}/src/fork/prompts/pi/tools`;
const copy = `${pi}/bash.md`;
const sloppy = "crates/edit/prompts/sloppy.md";
const wildcard = { "./prompts/*": "./src/prompts/*.md" };
const inherited = JSON.stringify({ exports: wildcard });
const source = "prompt-baselines/source.json";

async function repository(work: TempDir, directImports = false) {
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_"))),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: work.join("unused.gitconfig"),
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "file",
	};
	function run(expected: number, ...command: string[]) {
		const result = Bun.spawnSync(command, { cwd: work.path(), env });
		const output = result.stdout.toString() + result.stderr.toString();
		expect(result.exitCode, `${command.join(" ")}\n${output}`).toBe(expected);
		return output.trim();
	}
	const git = (...args: string[]) => run(0, "git", ...args);
	const drift = (expected: number, ...args: string[]) =>
		run(expected, process.execPath, "scripts/prompt-baseline.ts", "drift", ...args);
	const write = (file: string, text: string) => Bun.write(work.join(file), `${text}\n`);
	function commit(message: string) {
		git("add", "--", agent);
		git("commit", "-qm", message);
	}
	function publish() {
		commit("Update upstream prompts");
		const sha = git("rev-parse", "HEAD");
		git("update-ref", "refs/remotes/upstream/main", sha);
		git("switch", "fork");
		return sha;
	}
	function sync(sha: string, pending = false) {
		const subject = `sync(upstream): Update prompts (can1357/oh-my-pi@${sha})`;
		git("merge", "--no-ff", pending ? "--no-commit" : "--commit", "-m", subject, sha);
	}

	for (const file of ["prompt-baseline.ts", "prompt-baseline", "fork-delta.ts", "fork-delta.sh"]) {
		cpSync(path.join(import.meta.dir, file), work.join("scripts", file), { recursive: true });
	}
	git("init", "-q", "-b", "fork");
	git("config", "user.name", "Prompt fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("remote", "add", "upstream", "https://github.com/can1357/oh-my-pi.git");
	await write(manifest, inherited);
	commit("Export prompts");
	git("switch", "-c", "upstream");
	await write(bash, "Upstream shell");
	await write(grep, "Search");
	if (directImports) {
		await write(sloppy, "Native edit");
		git("add", "--", sloppy);
	}
	const upstream = publish();
	git("branch", "--set-upstream-to=upstream/main", "upstream");
	await write(copy, "PI shell");
	if (directImports) {
		for (const tool of ["grep", "bash-main", "edit"]) await write(`${pi}/${tool}.md`, `PI ${tool}`);
	}
	await write(
		manifest,
		JSON.stringify({ exports: { ...wildcard, "./prompts/tools/bash": "./src/fork/prompts/pi/tools/bash.md" } }),
	);
	commit("Customize shell prompt");
	sync(upstream);
	await write(source, JSON.stringify({ upstream, fork: git("rev-parse", "HEAD") }));
	git("add", "--", source);
	git("commit", "-qm", "Record source baseline");
	return { git, drift, write, publish, sync, run, upstream };
}

test("drift distinguishes inherited updates, preview-only changes and merged copy renames", async () => {
	await using work = await TempDir.create("omp-prompt-sync-");
	const { git, drift, write, publish, sync } = await repository(work);
	const requests = path.resolve(import.meta.dir, "../prompt-baselines");
	for (const file of ["requests.json", "tools.json", "text"]) {
		cpSync(path.join(requests, file), work.join("prompt-baselines", file), { recursive: true });
	}
	drift(0, "--requests", requests);
	git("switch", "upstream");
	await write(grep, "Updated search");
	sync(publish());
	git("switch", "upstream");
	const renamed = `${tools}/shell.md`;
	git("mv", bash, renamed);
	const update = publish();
	const merged = drift(0);
	expect(merged).toContain(grep);
	expect(merged).not.toContain(renamed);
	const preview = drift(1, "--preview");
	expect(preview).toContain(renamed);
	expect(preview).toContain(copy);
	sync(update);
	const report = drift(1);
	for (const file of [bash, renamed, copy]) expect(report).toContain(file);
}, 30_000);

test("drift tracks direct PI variants through staged merges, renames and preview", async () => {
	await using work = await TempDir.create("omp-prompt-direct-");
	const { git, drift, write, publish, sync } = await repository(work, true);
	git("switch", "upstream");
	await write(grep, "Updated search");
	const search = publish();
	expect(drift(1, "--preview")).toContain(`Fork 需复核：${pi}/grep.md`);
	sync(search, true);
	expect(drift(0, "--merge", search)).toContain(`Fork 需复核：${pi}/grep.md`);
	git("commit", "--no-edit");
	expect(drift(1)).toContain(`Fork 需复核：${pi}/grep.md`);

	git("switch", "upstream");
	const renamed = `${tools}/shell.md`;
	git("mv", bash, renamed);
	await write(sloppy, "Updated native edit");
	git("add", "--", sloppy);
	sync(publish());
	git("switch", "upstream");
	await write(renamed, "Updated shell");
	publish();
	const report = drift(1, "--preview");
	expect(report).toContain(`Fork 需复核：${pi}/edit.md`);
	const preview = report.split("上游预览（未合入）")[1];
	for (const file of [copy, `${pi}/bash-main.md`]) expect(preview).toContain(`Fork 需复核：${file}`);
}, 30_000);

test("drift flags lost exports and unstaged edits, deletions and untracked prompts", async () => {
	await using work = await TempDir.create("omp-prompt-local-");
	const { git, drift, write } = await repository(work);
	await write(manifest, inherited);
	expect(drift(1)).toContain("./prompts/tools/bash");
	git("restore", manifest);
	await write(bash, "Accidental upstream edit");
	rmSync(work.join(copy));
	const added = `${tools}/new.md`;
	await write(added, "Untracked");
	const report = drift(1);
	for (const file of [bash, copy, added]) expect(report).toContain(file);
}, 30_000);

test("merge gate reports affected copies and staged edits without reading unstaged changes", async () => {
	await using work = await TempDir.create("omp-prompt-merge-");
	const { git, drift, write, publish, sync, run, upstream } = await repository(work);
	git("switch", "upstream");
	await write(bash, "Updated upstream shell");
	const update = publish();
	expect(drift(1, "--preview")).toContain(copy);
	sync(update, true);
	drift(2, "--merge", upstream);
	const staged = `${tools}/staged.md`;
	await write(staged, "New staged prompt");
	git("add", "--", staged);
	rmSync(work.join(staged));
	await write(grep, "Unstaged search");
	await write(source, "invalid working tree baseline");
	const report = run(0, process.execPath, "scripts/fork-delta.ts", "--if-merge");
	for (const file of [bash, copy, staged]) expect(report).toContain(file);
	expect(report).not.toContain(grep);
}, 30_000);
