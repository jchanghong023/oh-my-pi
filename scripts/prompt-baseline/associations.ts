import { readFileSync } from "node:fs";
import path from "node:path";
import { git } from "./upstream";

const pkg = "packages/coding-agent/";
const manifest = `${pkg}package.json`;
const prompts = `${pkg}src/prompts/`;
const prefix = "./prompts/";
const wildcard = `${prefix}*`;

function promptExports(json: string) {
	const { exports } = JSON.parse(json) as { exports?: Record<string, unknown> };
	return new Map(Object.entries(exports ?? {}).filter(([key]) => key.startsWith(prefix)));
}

export function promptAssociations(root: string, base: { upstream: string; fork: string }, staged: boolean) {
	const before = promptExports(git(root, "show", `${base.fork}:${manifest}`));
	const current = promptExports(
		staged ? git(root, "show", `:${manifest}`) : readFileSync(path.join(root, manifest), "utf8"),
	);
	const copies = new Map<string, Set<string>>();
	function associate(source: string, copy: string) {
		const targets = copies.get(source);
		if (targets) targets.add(copy);
		else copies.set(source, new Set([copy]));
	}
	const issues: string[] = [];
	for (const key of new Set([...before.keys(), ...current.keys()])) {
		const target = current.get(key);
		if (key.includes("*")) {
			if (key !== wildcard || target !== "./src/prompts/*.md") {
				issues.push(`${manifest}：提示词通配映射异常 ${key} → ${JSON.stringify(target) ?? "缺失"}`);
			}
			continue;
		}
		if (before.has(key) && before.get(key) !== target) {
			issues.push(`${manifest}：${key} 从 ${before.get(key)} 改为 ${JSON.stringify(target) ?? "缺失"}`);
		}
		// The public key, not the relocated file's name, identifies the wildcard source.
		// Keep baseline overrides even if removed or redirected, including future upstream collisions.
		const source = `${prompts}${key.slice(prefix.length)}.md`;
		const original = before.has(key) ? before.get(key) : target;
		if (typeof original === "string" && original.startsWith("./src/fork/prompts/") && original.endsWith(".md")) {
			associate(source, pkg + original.slice(2));
			if (!before.has(key)) issues.push(`${manifest}：新增提示词映射需复核 ${key} → ${original}`);
		} else if (!before.has(key) && target !== `./${source.slice(pkg.length)}`) {
			issues.push(`${manifest}：提示词映射异常 ${key} → ${JSON.stringify(target)}`);
		}
	}

	// Direct imports can supplement a public override. Only link variants present
	// in the recorded Fork, never a file inferred from an incoming upstream name.
	const fork = `${pkg}src/fork/prompts/`;
	const variants = new Set(git(root, "ls-tree", "-r", "--name-only", "-z", base.fork, "--", fork).split("\0"));
	function direct(source: string, relative: string) {
		const copy = fork + relative;
		if (variants.has(copy)) associate(source, copy);
	}
	for (const tool of ["grep", "read", "write", "wait", "task", "todo", "eval"]) {
		direct(`${prompts}tools/${tool}.md`, `pi/tools/${tool}.md`);
	}
	for (const tool of ["bash", "eval"]) {
		direct(`${prompts}tools/${tool}.md`, `pi/tools/${tool}-main.md`);
	}
	direct(`${prompts}system/browser-user-session.md`, "pi/system/browser-user-session.md");
	direct(`${prompts}system/system-prompt.md`, "pi/system/pi.md");
	direct("crates/edit/prompts/sloppy.md", "pi/tools/edit.md");
	direct(`${pkg}src/edit/hashline-compact.md`, "tools/hashline-compact.md");

	// Carry in-place customizations across upstream renames into the preview.
	const changed = git(
		root,
		"diff",
		"--no-renames",
		"--diff-filter=M",
		"--name-only",
		"-z",
		base.upstream,
		base.fork,
		"--",
		prompts,
	);
	for (const file of changed.split("\0")) {
		if (file.endsWith(".md")) associate(file, file);
	}
	return { copies, issues };
}
