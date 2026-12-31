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

export function promptAssociations(
	root: string,
	base: { upstream: string; fork: string },
	staged: boolean,
): { copies: Map<string, string>; issues: string[] } {
	const before = promptExports(git(root, "show", `${base.fork}:${manifest}`));
	const current = promptExports(
		staged ? git(root, "show", `:${manifest}`) : readFileSync(path.join(root, manifest), "utf8"),
	);
	const copies = new Map<string, string>();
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
			copies.set(source, pkg + original.slice(2));
			if (!before.has(key)) issues.push(`${manifest}：新增提示词映射需复核 ${key} → ${original}`);
		} else if (!before.has(key) && target !== `./${source.slice(pkg.length)}`) {
			issues.push(`${manifest}：提示词映射异常 ${key} → ${JSON.stringify(target)}`);
		}
	}

	// In-place edits and the directly imported edit prompt bypass package exports.
	const edit = `${pkg}src/edit/hashline-compact.md`;
	const compact = `${pkg}src/fork/prompts/tools/hashline-compact.md`;
	const upstream = new Set(
		git(root, "ls-tree", "-r", "--name-only", "-z", base.upstream, "--", prompts, edit).split("\0"),
	);
	const changed = git(
		root,
		"diff",
		"--no-renames",
		"--diff-filter=AM",
		"--name-only",
		"-z",
		base.upstream,
		base.fork,
		"--",
		prompts,
		compact,
	);
	for (const file of changed.split("\0")) {
		if (file === compact && upstream.has(edit)) copies.set(edit, compact);
		else if (file.endsWith(".md") && upstream.has(file) && !copies.has(file)) copies.set(file, file);
	}
	return { copies, issues };
}
