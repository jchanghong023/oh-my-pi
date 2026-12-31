import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Baseline, compare, endpoint, load, model, save, variants } from "./prompt-baseline/records";
import { inspectDrift } from "./prompt-baseline/drift";
import { compareEvidence } from "./prompt-baseline/evidence";
import { extractUpstream, git, revisions } from "./prompt-baseline/upstream";

const root = path.resolve(import.meta.dir, "..");
const reference = path.join(root, "prompt-baselines");
const usage = `bun scripts/prompt-baseline.ts drift [--preview] [--requests <新目录>]
  离线检查源码：以 prompt-baselines/source.json 的已核对提交为准，对照最近合入的上游和当前工作树。
  --preview 另列本地 upstream 分支尚未合入的变化；--requests 另对照已采集的脱敏请求，不会调用模型。
  退出码 0 无需复核、1 有变化待复核、2 检查受阻。确认所有变动后再将 source.json 更新为对应的上游和 Fork 提交。
bun scripts/prompt-baseline.ts diff                         离线：上游 → Fork → PI
bun scripts/prompt-baseline.ts diff <基线目录> <新目录>      离线：按版本和场景检查变化，有变化返回 1
bun scripts/prompt-baseline.ts show <upstream|fork|pi> <场景>  还原完整脱敏请求（含重试）
  场景：baseline、grep、resume、switch（切换普通/PI 后恢复）、child、vibe、team、requirements、solution。
  diff 比较成功请求，按工具名称和派工角色对齐。不同的模型生成参数、上下文、耗时也会列出，不一定是模板变化。
bun scripts/prompt-baseline.ts capture --model ${model} [--save]
  仅限用户指定该免费模型的独立实测。Windows x64、Git、Bun、tar、OpenCode Go 登录及本地原生插件。
  使用最近合入的上游和当前工作树；读取临时配置中的登录副本，发送固定测试输入，禁用备用模型。
  默认保存至 verify-out 并与仓库基线比较。--save 只用于首次建立基线，不覆盖已有文件。`;

function report(before: Baseline, after: Baseline) {
	for (const variant of variants) {
		const diff = compare(before.samples[variant], after.samples[variant]);
		console.log(`${variant}：${diff.length} 处请求变化`);
		for (const item of diff) console.log(`  ${item}`);
		if (diff.length) process.exitCode = 1;
	}
}

async function drift(args: string[]): Promise<number> {
	const pending = args[0] === "--merge" ? args[1] : undefined;
	const preview = args[0] === "--preview";
	const rest = args.slice(preview ? 1 : 0);
	if (
		pending
			? args.length !== 2 || !/^[a-f0-9]{40}$/.test(pending)
			: rest.length && (rest[0] !== "--requests" || rest.length !== 2 || !rest[1])
	) {
		throw new Error(usage);
	}
	const { upstream } = revisions(root, pending);
	// A merge must not silently move its own comparison point.
	const base = pending
		? JSON.parse(git(root, "show", "HEAD:prompt-baselines/source.json"))
		: await Bun.file(path.join(reference, "source.json")).json();
	for (const sha of [base?.fork, base?.upstream]) {
		if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("无效的提示词源码基线");
	}
	const next = preview ? git(root, "rev-parse", "--verify", "refs/heads/upstream") : undefined;
	const review = inspectDrift(root, base, upstream, next, !!pending);
	if (pending) {
		if (review) console.log("合并提示：请复核上述提示词差异，未自动更新基线。");
		return 0;
	}
	const requests = rest.length ? compareEvidence(await load(reference), await load(rest[1])) : false;
	return review || requests ? 1 : 0;
}

const [action, ...args] = process.argv.slice(2);
if (!action || action === "--help") console.log(usage);
else if (action === "drift") {
	try {
		process.exitCode = await drift(args);
	} catch (error) {
		console.error("提示词检查受阻：", error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
} else if (action === "diff" && args.length === 0) {
	const { samples } = await load(reference);
	for (const [a, b] of [
		["upstream", "fork"],
		["fork", "pi"],
	] as const) {
		console.log(`${a} → ${b}`);
		for (const field of compare(samples[a], samples[b])) console.log(`  ${field}`);
	}
} else if (action === "diff" && args.length === 2) {
	report(await load(args[0]), await load(args[1]));
} else if (action === "show" && args.length === 2) {
	const v = variants.find(name => args[0] === name);
	const data = await load(reference);
	if (!v || !Object.hasOwn(data.samples[v], args[1])) throw new Error("没有对应版本或场景");
	console.log(JSON.stringify(data.samples[v][args[1]], null, 2));
} else if (
	action === "capture" &&
	args[0] === "--model" &&
	args[1] === model &&
	(args.length === 2 || (args[2] === "--save" && args.length === 3))
) {
	const first = args.includes("--save");
	if (first && existsSync(reference)) throw new Error("基线目录已存在，拒绝覆盖。去掉 --save 后可单独采集并比较。");
	if (process.platform !== "win32" || process.arch !== "x64")
		throw new Error("真实专项对照需要 Windows x64 和 ConPTY");
	const rev = revisions(root);
	const tmp = await mkdtemp(path.join(os.tmpdir(), "omp-prompt-source-"));
	const out = path.join(root, "verify-out", `prompt-baseline-${crypto.randomUUID()}`);
	await mkdir(path.dirname(out), { recursive: true });
	try {
		const upstream = await extractUpstream(root, tmp, rev.upstream);
		// The model policy reads both workspaces' role lists, loading both native
		// addons. On Windows the process owning those DLLs must exit before rm.
		const worker = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "prompt-baseline/capture.ts"), "--model", model, upstream],
			{ cwd: root, stdio: ["ignore", "inherit", "inherit"] },
		);
		const exit = await worker.exited;
		const samplesFile = Bun.file(path.join(tmp, "samples.json"));
		if (!(await samplesFile.exists())) throw new Error("采集失败，未发布基线");
		const result: Baseline = {
			version: 1,
			revisions: rev,
			platform: `${process.platform}-${process.arch}`,
			bun: Bun.version,
			model,
			endpoint,
			samples: await samplesFile.json(),
		};
		try {
			await save(out, result);
			assert.deepStrictEqual(await load(out), result, "保存后请求未能无损还原");
		} catch (error) {
			await rm(out, { recursive: true, force: true });
			throw error;
		}
		if (exit !== 0) {
			console.error(`部分场景失败，未发布基线。成功样本：${out}`);
			process.exitCode = 1;
		} else {
			if (first) await rename(out, reference);
			console.log(`脱敏基线：${first ? reference : out}`);
			if (!first && existsSync(reference)) report(await load(reference), result);
		}
	} finally {
		await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
	}
} else throw new Error(usage);
