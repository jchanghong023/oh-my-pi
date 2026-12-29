import * as path from "node:path";
import type { Context } from "./suite";

export async function git(t: Context, cwd: string, ...args: string[]) {
	const result = await t.run(
		[
			"git",
			"-c",
			"core.autocrlf=false",
			"-c",
			"user.name=OMP Acceptance",
			"-c",
			"user.email=omp@example.invalid",
			...args,
		],
		{ cwd },
	);
	t.check(result.code === 0, `git ${args.join(" ")} 成功`, result);
	return result.stdout.trimEnd();
}

export async function initGitProject(t: Context, branch: string, files?: Record<string, string>) {
	await git(t, t.cwd, "init", "-b", branch);
	if (!files) return;
	await git(t, t.cwd, "config", "core.autocrlf", "false");
	for (const [name, text] of Object.entries(files)) await Bun.write(path.join(t.cwd, name), text);
	await git(t, t.cwd, "add", ".");
	await git(t, t.cwd, "commit", "-m", "initial");
}

export async function saveTaskModelConfig(
	agent: string,
	{ task, ...extra }: { task?: { structured?: boolean; workerThreads?: number }; retry?: { enabled: boolean } } = {},
) {
	const model = "acceptance/plain-fixture";
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			defaultModel: model,
			enabledModels: [model],
			modelRoles: { default: model, smol: model, slow: model, plan: model },
			task: { structured: true, prewalk: false, ...task },
			...extra,
		}),
	);
}
