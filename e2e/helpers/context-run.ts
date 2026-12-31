import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exec } from "@oh-my-pi/pi-utils/ptree";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { findInstalledOmp } from "../../scripts/installed-omp";
import { freeModel, modelSessionDirectory, prepareContextRun } from "./model";
import { environment, safe } from "./runtime";
import type { Context } from "./suite";

interface Input {
	task: string;
	model?: string;
	files?: Record<string, string>;
}

const root = path.resolve(import.meta.dir, "../..");

async function launch(input: Input, destination: string, command: string[], cancellation?: AbortSignal) {
	cancellation?.throwIfAborted();
	await using temp = await TempDir.create("omp-context-side-");
	const dir = temp.path();
	const profile = "debug1";
	const env = await environment(dir, profile);
	const cwd = path.join(env.HOME, "project");
	await fs.mkdir(cwd);
	const timeout = AbortSignal.timeout(300_000);
	const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
	const args = await prepareContextRun(
		{
			root,
			dir,
			cwd,
			profile,
			env,
			signal,
			step: () => signal.throwIfAborted(),
			block(reason) {
				throw new Error(reason);
			},
		},
		input.model,
	);
	for (const [name, text] of Object.entries(input.files ?? {})) {
		const file = path.resolve(cwd, name);
		if (!file.startsWith(cwd + path.sep) || path.isAbsolute(name) || typeof text !== "string") {
			throw new Error(`初始文件必须是项目内的相对文本路径：${name}`);
		}
		await Bun.write(file, text);
	}
	signal.throwIfAborted();
	const id = crypto.randomUUID();
	const start = performance.now();
	const result = await exec([...command, ...args, "--session-id", id, "--no-title", "--print", "--", input.task], {
		cwd: root,
		env,
		signal,
		allowNonZero: true,
		allowAbort: true,
		stderr: "full",
	});
	cancellation?.throwIfAborted();
	const elapsedMs = Math.round(performance.now() - start);
	const sessions = modelSessionDirectory({ dir });
	const [journal] = new Bun.Glob(`*_${id}.jsonl`).scanSync({ cwd: sessions });
	await fs.mkdir(destination);
	const project = path.join(destination, "project");
	await fs.rename(cwd, project);
	await fs.rename(sessions, path.join(destination, "sessions"));
	return {
		command,
		id,
		project,
		elapsedMs,
		journal: journal ? path.join(destination, "sessions", journal) : null,
		exitCode: result.exitCode,
		error: signal.aborted
			? "超时"
			: result.exitCode !== 0 || !journal
				? safe(result.stderr || result.stdout).slice(-800)
				: undefined,
	};
}

/** Launch only. The invoking session inspects both original journals and work products. */
export async function launchContextPair(input: Input, t?: Pick<Context, "signal" | "block">) {
	if (!input.task?.trim()) throw new Error("缺少实测任务");
	const installed = await findInstalledOmp(t?.block);
	const output = await TempDir.create("omp-context-pair-");
	try {
		const baseline = await launch(input, output.join("installed"), [installed], t?.signal);
		const candidate = await launch(input, output.join("source"), [process.execPath, "dev"], t?.signal);
		t?.signal.throwIfAborted();
		return { directory: output.path(), model: input.model ?? freeModel, baseline, candidate };
	} catch (error) {
		await output.remove();
		throw error;
	}
}

if (import.meta.main) {
	const pair = await launchContextPair(await Bun.stdin.json());
	console.log(JSON.stringify(pair));
	if ([pair.baseline, pair.candidate].some(side => side.exitCode !== 0 || !side.journal)) process.exitCode = 1;
}
