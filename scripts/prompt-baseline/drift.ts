import { promptAssociations } from "./associations";
import { git } from "./upstream";

const scope = [
	":(glob,icase)packages/*/src/**/*.md",
	":(glob,icase)crates/*/prompts/**/*.md",
	":(glob,icase)packages/coding-agent/src/fork/prompts/**/*.ts",
	":(exclude,glob,icase)**/*.d.ts",
	":(exclude,glob,icase)**/vendor/**",
];

function files(output: string): string[] {
	return output ? output.slice(0, -1).split("\0") : [];
}

function display(file: string): string {
	return /\p{Cc}/u.test(file) ? JSON.stringify(file) : file;
}

const actions: Record<string, string> = { A: "新增", D: "删除", R: "改名", M: "修改", T: "类型变化" };

function changes(root: string, ...revs: string[]) {
	const fields = files(git(root, "diff", "--name-status", "-z", "--find-renames", ...revs, "--", ...scope));
	const result: { action: string; paths: string[] }[] = [];
	for (let i = 0; i < fields.length;) {
		const status = fields[i++][0];
		const paths = [fields[i++]];
		if (status === "R") paths.push(fields[i++]);
		const action = actions[status];
		if (!action) throw new Error(`无法识别 Git 变更：${status}`);
		result.push({ action, paths });
	}
	return result;
}

export function inspectDrift(
	root: string,
	base: { upstream: string; fork: string },
	target: string,
	preview?: string,
	staged = false,
): boolean {
	for (const sha of new Set([base.upstream, base.fork, target, ...(preview === undefined ? [] : [preview])])) {
		if (!/^[0-9a-f]{40}$/.test(sha) || git(root, "cat-file", "-t", sha) !== "commit") {
			throw new Error(`无效的提示词版本：${sha}`);
		}
	}
	git(root, "merge-base", "--is-ancestor", base.upstream, base.fork);
	git(root, "merge-base", "--is-ancestor", base.fork, "HEAD");
	git(root, "merge-base", "--is-ancestor", base.upstream, target);
	if (preview) git(root, "merge-base", "--is-ancestor", target, preview);

	const { copies, issues } = promptAssociations(root, base, staged);
	let review = issues.length > 0;
	for (const issue of issues) console.log(`Fork 需复核：${issue}`);

	// A path is inherited only if both snapshots match their respective upstream.
	// Compare both sides of the remaining paths: the Fork can stay unchanged while
	// a merge silently drops the incoming edit, or discard an existing customization.
	const local = staged ? ["--cached"] : [];
	const divergent = new Set<string>();
	for (const args of [
		[base.upstream, base.fork],
		[...local, target],
	]) {
		for (const file of files(git(root, "diff", "--name-only", "-z", "--no-renames", ...args, "--", ...scope))) {
			divergent.add(file);
		}
	}

	function upstream(from: string, to: string, label: string) {
		const delta = changes(root, from, to);
		console.log(`${label} ${from} → ${to}：${delta.length} 项`);
		for (const { action, paths } of delta) {
			console.log(`  ${action} ${paths.map(display).join(" → ")}`);
			const affected = new Set<string>();
			for (const file of paths) {
				const variants = copies.get(file);
				if (variants) for (const copy of variants) affected.add(copy);
				if (divergent.has(file)) affected.add(file);
			}
			if (preview && from === base.upstream && paths.length === 2) {
				const previous = copies.get(paths[0]);
				const current = copies.get(paths[1]);
				if (previous) copies.set(paths[1], current ? previous.union(current) : previous);
			}
			for (const file of affected) {
				console.log(`    Fork 需复核：${display(file)}`);
				review = true;
			}
		}
	}
	upstream(base.upstream, target, "上游");
	if (preview) upstream(target, preview, "上游预览（未合入）");

	console.log(`Fork ${base.fork} → ${staged ? "暂存区" : "工作树"}`);
	for (const { action, paths } of changes(root, ...local, base.fork)) {
		if (!paths.some(file => divergent.has(file))) continue;
		console.log(`  需复核：${action} ${paths.map(display).join(" → ")}`);
		review = true;
	}
	if (!staged) {
		for (const file of files(git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", ...scope))) {
			console.log(`  需复核：新增（未跟踪）${display(file)}`);
			review = true;
		}
	}
	return review;
}
