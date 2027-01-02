import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { freeModel } from "../e2e/helpers/model";
import { findInstalledOmp } from "./installed-omp";
import { type ContextPairResult, type ContextRunInput, launchContextPair, recoverContextPair } from "./jch-context-run";
import { summarizePairs } from "./jch-context-score";

export interface BatchInput {
	mode: "batch";
	model?: string;
	files?: ContextRunInput["files"];
	tasks: Array<{ name: string } & Pick<ContextRunInput, "task" | "files" | "score">>;
	comparisons: Array<{ name: string } & Pick<ContextRunInput, "mode" | "pi" | "variable" | "target">>;
	repeat?: number;
	concurrency?: number;
	resume?: { directory: string; approved: true; retry?: string[] };
}

type BatchPlan = Omit<BatchInput, "resume" | "repeat" | "concurrency" | "model"> & {
	model: string;
	repeat: number;
	concurrency: number;
};
type Pair = { id: string; task: string; comparison: string; round: number };
type AttemptResult = { runId: string; pairId: string; attempt: number; sourceError?: string } & (
	| { result: ContextPairResult }
	| { error: string; missingInstalled?: true }
);
type Attempt = { directory: string; record?: AttemptResult };
type Entry = Pair & {
	status: "pending" | "interrupted" | "failed" | ContextPairResult["status"];
	attempts: Array<{ directory: string; status: string; resultPath: string | null }>;
};
type SourceIdentity = {
	checkout: string;
	head: string;
	changes: string;
	installed: { path: string; hash: string } | null;
};
type Origin = {
	format: "omp-jch-context-batch-v1";
	directory: string;
	runId: string;
	planHash: string;
	source: SourceIdentity;
};

type PairLauncher = typeof launchContextPair;
type PairRecovery = typeof recoverContextPair;
const root = path.resolve(import.meta.dir, "..");

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function digest(content: string | Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		return Object.fromEntries(
			Object.keys(item)
				.sort()
				.map(key => [key, item[key]]),
		);
	});
}

function validateFiles(files: unknown, label: string): void {
	if (files === undefined) return;
	if (
		!files ||
		typeof files !== "object" ||
		Array.isArray(files) ||
		Object.values(files).some(v => typeof v !== "string")
	) {
		throw new Error(`${label}必须是文件路径到文本内容的映射`);
	}
}

function validateNames(items: unknown, label: string): void {
	if (!Array.isArray(items) || items.length === 0) throw new Error(`至少需要一个${label}`);
	const names = new Set<string>();
	for (const item of items) {
		if (!item || typeof item.name !== "string" || !item.name.trim()) throw new Error(`${label}名称不能为空`);
		if (names.has(item.name)) throw new Error(`${label}名称重复：${item.name}`);
		names.add(item.name);
	}
}

function planFor(input: BatchInput): BatchPlan {
	if (input?.mode !== "batch") throw new Error('批量计划必须指定 mode: "batch"');
	validateNames(input.tasks, "任务");
	validateNames(input.comparisons, "对照");
	validateFiles(input.files, "共同初始文件");
	const model = input.model === undefined ? freeModel : input.model;
	if (typeof model !== "string" || !/^[\w.-]+\/[^\s,*?]+$/.test(model)) {
		throw new Error("请明确指定单个 provider/model");
	}
	const repeat = input.repeat === undefined ? 1 : input.repeat;
	const concurrency = input.concurrency === undefined ? 1 : input.concurrency;
	if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("repeat 必须为正整数");
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("concurrency 必须为正整数");
	if (!Number.isSafeInteger(input.tasks.length * input.comparisons.length * repeat * 2)) {
		throw new Error("会话预算超出安全整数范围");
	}
	const tasks = input.tasks.map(({ name, task, files, score }) => {
		if (typeof task !== "string" || !task.trim()) throw new Error(`缺少实测任务：${name}`);
		validateFiles(files, `任务 ${name} 的初始文件`);
		return { name, task, files, score };
	});
	const comparisons = input.comparisons.map(({ name, mode = "version", pi = false, variable, target }) => {
		if (mode !== "version" && mode !== "variant" && mode !== "mode") throw new Error(`未知实测模式：${mode}`);
		if (typeof pi !== "boolean" || (mode === "mode" && pi)) throw new Error(`对照 ${name} 的 pi 设置无效`);
		if ((mode === "variant") !== (variable !== undefined)) throw new Error(`对照 ${name} 的 variable 设置无效`);
		return { name, mode, pi, variable, target };
	});
	// Snapshot caller-owned nested values before any asynchronous work.
	return structuredClone({ mode: "batch", model, files: input.files, tasks, comparisons, repeat, concurrency });
}

async function git(...args: string[]): Promise<Buffer> {
	const command = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	const [out, err, status] = await Promise.all([
		new Response(command.stdout).arrayBuffer(),
		new Response(command.stderr).text(),
		command.exited,
	]);
	if (status !== 0) throw new Error(`无法核对批量运行的源码来源：git ${args[0]}: ${err.trim()}`);
	return Buffer.from(out);
}

async function sourceIdentity(plan: BatchPlan): Promise<SourceIdentity> {
	const [checkout, head, diff, untracked] = await Promise.all([
		fs.realpath(root),
		git("rev-parse", "HEAD"),
		git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--"),
		git("ls-files", "--others", "--exclude-standard", "-z"),
	]);
	const changes = createHash("sha256").update(diff);
	for (const file of untracked.toString().split("\0").filter(Boolean).sort()) {
		const absolute = path.join(checkout, file);
		const stat = await fs.lstat(absolute);
		const content = stat.isSymbolicLink()
			? await fs.readlink(absolute)
			: stat.isFile()
				? digest(await fs.readFile(absolute))
				: null;
		changes.update(JSON.stringify([file, stat.mode, content]));
	}
	let installed: { path: string; hash: string } | null = null;
	if (plan.comparisons.some(item => item.mode === "version")) {
		const executable = await findInstalledOmp().catch(() => undefined);
		if (executable) installed = { path: await fs.realpath(executable), hash: digest(await fs.readFile(executable)) };
	}
	return { checkout, head: head.toString().trim(), changes: changes.digest("hex"), installed };
}

async function saveJson(file: string, data: unknown): Promise<void> {
	const temp = `${file}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
		await fs.rename(temp, file);
	} finally {
		await fs.rm(temp, { force: true });
	}
}

async function readJson<T>(file: string): Promise<T> {
	return JSON.parse(await fs.readFile(file, "utf8")) as T;
}

function attemptPath(directory: string, index: number): string {
	return path.join(directory, `attempt-${String(index).padStart(6, "0")}`);
}

function attemptStatus(attempt?: Attempt): Entry["status"] {
	if (!attempt) return "pending";
	if (!attempt.record) return "interrupted";
	if (attempt.record.sourceError) return "failed";
	if ("result" in attempt.record) return attempt.record.result.status;
	return attempt.record.missingInstalled ? "preflight-failed" : "failed";
}

function pairInput(
	plan: BatchPlan,
	task: BatchPlan["tasks"][number],
	comparison: BatchPlan["comparisons"][number],
): ContextRunInput {
	return {
		task: task.task,
		score: task.score,
		model: plan.model,
		files: { ...plan.files, ...task.files },
		mode: comparison.mode,
		pi: comparison.pi,
		variable: comparison.variable,
		target: comparison.target,
	};
}

async function loadAttempts(runId: string, pair: Pair, directory: string): Promise<Attempt[]> {
	const children = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
		if (errorCode(error) === "ENOENT") return [];
		throw error;
	});
	const attempts: Attempt[] = [];
	for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
		const index = attempts.length + 1;
		const dir = attemptPath(directory, index);
		if (!child.isDirectory() || child.name !== path.basename(dir) || attemptStatus(attempts.at(-1)) === "ready") {
			throw new Error(`配对 ${pair.id} 的尝试清单与运行来源不符`);
		}
		const record = await readJson<AttemptResult>(path.join(dir, "result.json")).catch(error => {
			if (errorCode(error) === "ENOENT") return undefined;
			throw error;
		});
		if (record !== undefined) {
			const sourceMatches = record?.runId === runId && record.pairId === pair.id && record.attempt === index;
			const resultMatches =
				record &&
				("result" in record
					? record.result?.directory === dir &&
						["ready", "preflight-failed", "partial", "failed"].includes(record.result.status)
					: typeof record.error === "string");
			if (!sourceMatches || !resultMatches) throw new Error(`配对 ${pair.id} 第 ${index} 次结果与运行来源不符`);
		}
		attempts.push({ directory: dir, record });
	}
	return attempts;
}

/** Execute batches using the same pair launcher as the single-pair entry point. */
export async function launchContextBatch(
	input: BatchInput,
	launchPair: PairLauncher = launchContextPair,
	outputDirectory?: string,
	recoverPair: PairRecovery = recoverContextPair,
) {
	let directory: string | null = null;
	let lock: FileLockHandle | null = null;
	let stopped = false;
	let interrupted = false;
	const onInterrupt = () => {
		interrupted = stopped = true;
		process.stderr.write("[jch-context] 批次收到中断，停止调度并等待已启动配对保存结果\n");
	};
	try {
		let plan = planFor(input);
		const resume = input.resume ? structuredClone(input.resume) : undefined;
		if (input.resume !== undefined) {
			const retry = resume?.retry;
			const validRetry =
				retry === undefined ||
				(Array.isArray(retry) && retry.every(id => typeof id === "string") && new Set(retry).size === retry.length);
			if (
				!resume ||
				resume.approved !== true ||
				typeof resume.directory !== "string" ||
				!resume.directory.trim() ||
				!validRetry
			) {
				throw new Error("续测需要明确批准、原批次目录和不重复的逐项重试 ID");
			}
		}
		const requestedPlanHash = digest(stableJson(plan));
		directory = resume
			? await fs.realpath(resume.directory)
			: await fs.realpath(outputDirectory ?? (await fs.mkdtemp(path.join(os.tmpdir(), "omp-context-batch-"))));
		const batchDirectory = directory;
		const planPath = path.join(directory, "plan.json");
		const originPath = path.join(directory, "origin.json");
		lock = tryAcquireFileLock(originPath);
		if (!lock) throw new Error("该批次正在运行或续测，不会重复启动配对");
		process.on("SIGINT", onInterrupt);
		process.on("SIGTERM", onInterrupt);

		const source = await sourceIdentity(plan);
		const origin: Origin = resume
			? await readJson<Origin>(originPath)
			: { format: "omp-jch-context-batch-v1", directory, runId: randomUUID(), planHash: requestedPlanHash, source };
		const mismatched = "续测计划、源码、安装版或批次来源与原运行不一致";
		const installBackfill =
			resume &&
			origin.source?.installed === null &&
			source.installed !== null &&
			stableJson({ ...origin.source, installed: source.installed }) === stableJson(source);
		if (resume) {
			plan = await readJson<BatchPlan>(planPath);
			if (
				origin.format !== "omp-jch-context-batch-v1" ||
				origin.directory !== directory ||
				typeof origin.runId !== "string" ||
				origin.planHash !== requestedPlanHash ||
				digest(stableJson(plan)) !== requestedPlanHash ||
				(!installBackfill && stableJson(origin.source) !== stableJson(source))
			) {
				throw new Error(mismatched);
			}
		} else {
			await saveJson(planPath, plan);
			await saveJson(originPath, origin);
		}
		const pairs: Array<{
			pair: Pair;
			task: BatchPlan["tasks"][number];
			comparison: BatchPlan["comparisons"][number];
			attempts: Attempt[];
		}> = [];
		for (const [ti, task] of plan.tasks.entries()) {
			for (const [ci, comparison] of plan.comparisons.entries()) {
				for (let round = 1; round <= plan.repeat; round++) {
					const pair = {
						id: `t${ti + 1}-c${ci + 1}-r${round}`,
						task: task.name,
						comparison: comparison.name,
						round,
					};
					const attempts = resume ? await loadAttempts(origin.runId, pair, path.join(directory, pair.id)) : [];
					pairs.push({ pair, task, comparison, attempts });
				}
			}
		}
		if (
			installBackfill &&
			pairs.some(
				({ comparison, attempts }) =>
					comparison.mode === "version" &&
					attempts.some(
						({ record }) =>
							!record ||
							("result" in record ? record.result.status !== "preflight-failed" : !record.missingInstalled),
					),
			)
		) {
			throw new Error(`${mismatched}：无法确认安装版从未用于会话`);
		}
		const retry = new Set(resume?.retry);
		for (const id of retry) {
			const last = pairs.find(item => item.pair.id === id)?.attempts.at(-1);
			if (!last || attemptStatus(last) === "ready") throw new Error(`重试 ID 不是未完成且可能已启动的配对：${id}`);
		}
		// Recover incomplete bookkeeping before deciding whether authorized retries are still needed.
		for (const { pair, task, comparison, attempts } of pairs) {
			const last = attempts.at(-1);
			if (!last || last.record) continue;
			const result = await recoverPair(pairInput(plan, task, comparison), last.directory);
			if (!result) continue;
			const record = { runId: origin.runId, pairId: pair.id, attempt: attempts.length, result };
			await saveJson(path.join(last.directory, "result.json"), record);
			last.record = record;
			retry.delete(pair.id);
		}
		if (installBackfill) {
			origin.source = source;
			await saveJson(originPath, origin);
		}
		const queue = pairs.filter(
			({ pair, attempts }) =>
				!attempts.length || attemptStatus(attempts.at(-1)) === "preflight-failed" || retry.has(pair.id),
		);
		const planSessionBudget = pairs.length * 2;
		const sessionBudget = queue.length * 2;
		const manifestPath = path.join(directory, "manifest.json");
		const summaryPath = path.join(directory, "summary.json");
		const manifestFor = () => {
			const entries: Entry[] = pairs.map(({ pair, attempts }) => ({
				...pair,
				status: attemptStatus(attempts.at(-1)),
				attempts: attempts.map(attempt => ({
					directory: attempt.directory,
					status: attemptStatus(attempt),
					resultPath: attempt.record ? path.join(attempt.directory, "result.json") : null,
				})),
			}));
			return {
				planPath,
				planSessionBudget,
				sessionBudget,
				concurrency: plan.concurrency,
				pairs: entries,
				completed: entries.filter(entry => entry.status === "ready").map(entry => entry.id),
				unfinished: entries.filter(entry => entry.status !== "ready").map(entry => entry.id),
			};
		};
		await saveJson(manifestPath, manifestFor());
		process.stderr.write(
			`[jch-context] 批次计划：${JSON.stringify({
				directory,
				planSessionBudget,
				sessionBudget,
				concurrency: plan.concurrency,
				model: plan.model,
				repeat: plan.repeat,
				files: Object.keys(plan.files ?? {}),
				tasks: plan.tasks.map(({ name, task, files, score }) => ({
					name,
					task,
					files: Object.keys(files ?? {}),
					score,
				})),
				comparisons: plan.comparisons.map(({ name, mode, pi, variable }) => ({
					name,
					mode,
					pi,
					variable: variable?.name,
				})),
			})}\n`,
		);
		const expectedSource = stableJson(origin.source);
		const checkSource = async (stage: string): Promise<string | undefined> => {
			try {
				if (stableJson(await sourceIdentity(plan)) === expectedSource) return;
				return `${stage}发现批次源码或安装版来源漂移`;
			} catch (error) {
				return `${stage}无法核对批次来源：${message(error)}`;
			}
		};
		const onSideFailure = () => {
			stopped = true;
		};
		const blockers: string[] = [];
		let cursor = 0;
		const work = async () => {
			while (!stopped && cursor < queue.length) {
				const { pair, task, comparison, attempts } = queue[cursor++];
				const pairDirectory = path.join(batchDirectory, pair.id);
				try {
					await fs.mkdir(pairDirectory, { recursive: true });
					if (stopped) return;
					const index = attempts.length + 1;
					const destination = attemptPath(pairDirectory, index);
					// This durable marker precedes launch. A missing result never implies no session started.
					await fs.mkdir(destination);
					const attempt: Attempt = { directory: destination };
					attempts.push(attempt);
					const sourceError = stopped ? undefined : await checkSource("启动前");
					if (sourceError) {
						stopped = true;
						blockers.push(`配对 ${pair.id}：${sourceError}`);
					}
					if (stopped) {
						await fs.rmdir(destination);
						attempts.pop();
						return;
					}
					const key = { runId: origin.runId, pairId: pair.id, attempt: index };
					process.stderr.write(`[jch-context] ${pair.id} 尝试 ${index}，正在执行；证据目录：${destination}\n`);
					let record: AttemptResult;
					try {
						if (comparison.mode === "version" && !origin.source.installed) {
							stopped = true;
							record = {
								...key,
								error: "未找到安装版 omp.exe，请检查 PI_INSTALL_DIR。",
								missingInstalled: true,
							};
						} else {
							const result = await launchPair(pairInput(plan, task, comparison), undefined, {
								outputDirectory: destination,
								parallel: true,
								onSideFailure,
							});
							if (result.status !== "ready") stopped = true;
							record = { ...key, result };
						}
					} catch (error) {
						stopped = true;
						record = { ...key, error: message(error) };
					}
					const finalSourceError = await checkSource("结束后");
					if (finalSourceError) {
						stopped = true;
						record.sourceError = finalSourceError;
					}
					await saveJson(path.join(destination, "result.json"), record);
					attempt.record = record;
					process.stderr.write(`[jch-context] ${pair.id} 尝试 ${index}：${attemptStatus(attempt)}\n`);
				} catch (error) {
					stopped = true;
					throw new Error(`配对 ${pair.id} 无法持久化：${message(error)}`);
				}
			}
		};
		const workers = await Promise.allSettled(Array.from({ length: Math.min(plan.concurrency, queue.length) }, work));
		blockers.push(...workers.flatMap(worker => (worker.status === "rejected" ? [message(worker.reason)] : [])));
		if (interrupted) blockers.push("批次中断，已保留在途配对证据");
		for (const { pair, attempts } of pairs) {
			const attempt = attempts.at(-1);
			if (!attempt) continue;
			const { record } = attempt;
			if (!record) blockers.push(`${pair.id}：可能已启动，仅可在明确逐项批准后重试`);
			else if (record.sourceError) blockers.push(`${pair.id}：${record.sourceError}；原证据已保留，不纳入统计`);
			else if ("error" in record) blockers.push(`${pair.id}：${record.error}`);
			else if (record.result.status !== "ready") {
				const { baseline, candidate, preflight, status, notes } = record.result;
				const details = [
					baseline?.error,
					baseline?.evidenceError,
					candidate?.error,
					candidate?.evidenceError,
					...preflight.failures,
					...notes,
				];
				blockers.push(`${pair.id}：${[status, ...details.filter(Boolean)].join("；")}`);
			}
		}
		const manifest = manifestFor();
		const summary = plan.comparisons.map(({ name }) => {
			const group = pairs.filter(({ pair }) => pair.comparison === name);
			const results = group.flatMap(({ pair, attempts }) => {
				const record = attempts.at(-1)?.record;
				return record && !record.sourceError && "result" in record ? [{ id: pair.id, result: record.result }] : [];
			});
			return {
				comparison: name,
				plannedPairs: group.length,
				resultPairIds: results.map(({ id }) => id),
				missingResults: group.flatMap(({ pair, attempts }) => {
					const record = attempts.at(-1)?.record;
					return !record || record.sourceError || !("result" in record)
						? [{ id: pair.id, status: attemptStatus(attempts.at(-1)) }]
						: [];
				}),
				statistics: summarizePairs(results.map(({ result }) => result)),
			};
		});
		await saveJson(manifestPath, manifest);
		await saveJson(summaryPath, summary);
		const status = manifest.unfinished.length || blockers.length ? "blocked" : "ready";
		return { status, directory, manifest, summary, manifestPath, summaryPath, blockers } as const;
	} catch (error) {
		return {
			status: "blocked",
			directory,
			manifest: null,
			summary: null,
			manifestPath: null,
			summaryPath: null,
			blockers: [message(error)],
		} as const;
	} finally {
		process.off("SIGINT", onInterrupt);
		process.off("SIGTERM", onInterrupt);
		lock?.release();
	}
}
