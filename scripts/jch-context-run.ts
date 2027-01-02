import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exec, type ExecResult } from "@oh-my-pi/pi-utils/ptree";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { modelSessionDirectory, prepareContextRun } from "../e2e/helpers/model";
import { environment, safe } from "../e2e/helpers/runtime";
import type { Context } from "../e2e/helpers/suite";
import { findInstalledOmp } from "./installed-omp";
import { launchContextBatch, type BatchInput } from "./jch-context-batch";
import { type ContextScore, type ScoreInput, scoreSide, validateScore } from "./jch-context-score";
import {
	type ContextRunInput,
	evaluatePreflight,
	type NormalizedContextRun,
	type NormalizedSide,
	normalizeContextInput,
	type PreflightResult,
	type PreflightSideObservation,
} from "./jch-context-preflight";
import {
	analyzeContextEvidence,
	compareProjectFiles,
	readContextJournal,
	type ContextSessionEvidence,
	validateJournalParser,
} from "./jch-context-evidence";

export type { ContextRunInput } from "./jch-context-preflight";

const root = path.resolve(import.meta.dir, "..");
const profile = "debug1";
const cliPath = path.join(root, "packages/coding-agent/src/cli.ts");

interface PhaseRecord {
	name: string;
	status: "running" | "ok" | "failed" | "skipped";
	elapsedMs: number;
	detail?: string;
}

export interface SideResult {
	score?: ContextScore;
	label: "baseline" | "candidate";
	command: string[];
	id: string;
	project: string | null;
	elapsedMs: number;
	journal: string | null;
	exitCode: number | null;
	error?: string;
	evidence: ContextSessionEvidence | null;
	evidenceError?: string;
	stdoutPath: string | null;
	stderrPath: string | null;
}

export interface ContextPairResult {
	mode: NormalizedContextRun["mode"];
	model: string;
	directory: string;
	status: "ready" | "preflight-failed" | "partial" | "failed";
	requiresUserDecision: boolean;
	preflight: PreflightResult;
	variable?: NormalizedContextRun["variable"];
	baseline: SideResult | null;
	candidate: SideResult | null;
	phases: PhaseRecord[];
	notes: string[];
}

function progress(
	phases: PhaseRecord[],
	name: string,
	status: PhaseRecord["status"],
	started: number,
	detail?: string,
): PhaseRecord {
	const elapsedMs = Math.round(performance.now() - started);
	const entry: PhaseRecord = { name, status, elapsedMs, ...(detail ? { detail: safe(detail) } : {}) };
	phases.push(entry);
	process.stderr.write(`[jch-context] ${name}: ${status}${detail ? ` (${safe(detail)})` : ""} ${elapsedMs}ms\n`);
	return entry;
}

function normalizePathKey(file: string): string {
	const resolved = path.resolve(file).replaceAll("\\", "/");
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loaderFor(file: string): string {
	const extension = path.extname(file).toLowerCase();
	if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
	if (extension === ".tsx") return "tsx";
	if (extension === ".js" || extension === ".mjs" || extension === ".cjs") return "js";
	if (extension === ".jsx") return "jsx";
	if (extension === ".json") return "json";
	return "text";
}

async function writeVariantPreload(dir: string, source: NormalizedSide["source"]): Promise<string | undefined> {
	if (source.length === 0) return undefined;
	const overrides = Object.fromEntries(
		source.map(item => [
			normalizePathKey(item.absolute),
			{ contents: item.content, loader: loaderFor(item.absolute) },
		]),
	);
	const pathPatterns = source.flatMap(item => {
		const slash = item.absolute.replaceAll("\\", "/");
		return [slash, slash.replaceAll("/", "\\")];
	});
	const pattern = `^(?:${pathPatterns.map(escapeRegExp).join("|")})$`;
	const preloadPath = path.join(dir, "variant-preload.ts");
	await Bun.write(
		preloadPath,
		`import { plugin } from "bun";
import * as path from "node:path";
const overrides = ${JSON.stringify(overrides)};
const key = (file: string) => {
	const resolved = path.resolve(file).replaceAll("\\\\", "/");
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
plugin({
	name: "context-run-variant",
	setup(build) {
		build.onLoad({ filter: new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(process.platform === "win32" ? "i" : "")}) }, args => {
			const item = overrides[key(args.path)];
			if (!item) throw new Error(\`源码覆盖未命中：\${args.path}\`);
			return { contents: item.contents, loader: item.loader as "ts" | "tsx" | "js" | "jsx" | "json" | "text" };
		});
	},
});
`,
	);
	return preloadPath;
}

async function writeProjectFiles(cwd: string, files: Record<string, string>): Promise<void> {
	for (const [name, content] of Object.entries(files)) {
		const file = path.resolve(cwd, name);
		if (!file.startsWith(cwd + path.sep) || path.isAbsolute(name) || typeof content !== "string") {
			throw new Error(`初始文件必须是项目内的相对文本路径：${name}`);
		}
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, content);
	}
}

async function prepareSide(
	dir: string,
	side: NormalizedSide,
	normalized: NormalizedContextRun,
	signal: AbortSignal,
): Promise<{ env: Record<string, string>; cwd: string; args: string[] }> {
	const env = await environment(dir, profile);
	const cwd = path.join(env.HOME!, "project");
	await fs.mkdir(cwd);
	const rawArgs = await prepareContextRun(
		{
			root,
			dir,
			cwd,
			profile,
			env,
			signal,
			step: () => signal.throwIfAborted(),
			block(reason): never {
				throw new Error(reason);
			},
		},
		normalized.model,
	);
	// The shared automatic-test helper disables context files; manual context comparisons need them.
	const args = rawArgs.filter(arg => arg !== "--no-context-files" && arg !== "--no-rules");
	await writeProjectFiles(cwd, side.files);
	return { env, cwd, args };
}

function previewCommand(
	label: NormalizedSide["label"],
	normalized: NormalizedContextRun,
	preload: string | undefined,
	installed: string | undefined,
): string[] {
	if (normalized.mode === "version" && label === "baseline") {
		if (!installed) throw new Error("未找到安装版 omp.exe");
		return [installed];
	}
	return [process.execPath, ...(preload ? ["--preload", preload] : []), cliPath];
}

function launchCommand(
	side: NormalizedSide,
	normalized: NormalizedContextRun,
	preload: string | undefined,
	installed: string | undefined,
): string[] {
	const command =
		normalized.mode === "version"
			? side.label === "baseline"
				? previewCommand(side.label, normalized, preload, installed)
				: [process.execPath, "run", "dev"]
			: [
					process.execPath,
					"--preload",
					path.join(import.meta.dir, "jch-context-request.ts"),
					...(preload ? ["--preload", preload] : []),
					cliPath,
				];
	if (side.pi) command.push("--pi");
	return command;
}

function parseToolNames(output: string): string[] {
	const names: string[] = [];
	for (const match of Bun.stripANSI(output).matchAll(/^# Tool:\s+(.+?)\s*$/gm)) names.push(match[1]!);
	return [...new Set(names)];
}

async function renderPreflightSide(
	normalized: NormalizedContextRun,
	label: NormalizedSide["label"],
	outputDirectory: string,
	t: Pick<Context, "signal"> | undefined,
	installed: string | undefined,
	phases: PhaseRecord[],
): Promise<{ observation: PreflightSideObservation; failure?: string }> {
	const side = label === "baseline" ? normalized.baseline : normalized.candidate;
	const started = performance.now();
	try {
		await using temp = await TempDir.create(`omp-context-preflight-${label}-`);
		const dir = temp.path();
		const timeout = AbortSignal.timeout(60_000);
		const signal = t?.signal ? AbortSignal.any([t.signal, timeout]) : timeout;
		const { env, cwd } = await prepareSide(dir, side, normalized, signal);
		const previewEnv = { ...env, JCH_CONTEXT_PREFLIGHT: "1", PI_CONFIG_FILES: path.join(dir, "model-policy.yml") };
		const preload = await writeVariantPreload(dir, side.source);
		const base = previewCommand(label, normalized, preload, installed);
		base.push("render-system", "-p");
		// Older installed builds lack this flag. An empty isolated profile and a plain
		// fixture have no project extension source; require the flag for project config.
		if (
			normalized.mode !== "version" ||
			label !== "baseline" ||
			Object.keys(side.files).some(name => /^(?:\.omp|\.pi|\.claude|\.agents)\//i.test(name))
		) {
			base.push("--no-extensions");
		}
		if (side.pi) base.push("--pi");
		const run = async (extra: string[]) => {
			try {
				const result = await exec([...base, ...extra, "--model", normalized.model], {
					cwd,
					env: previewEnv,
					signal,
					allowNonZero: true,
					allowAbort: true,
					stderr: "full",
				});
				return result;
			} catch (error) {
				throw new Error(error instanceof Error ? error.message : String(error));
			}
		};
		const promptResult = await run([]);
		if (promptResult.exitCode !== 0) {
			throw new Error(`render-system 失败：${safe(promptResult.stderr || promptResult.stdout).slice(-800)}`);
		}
		const toolsResult = await run(["--tool-prompts"]);
		if (toolsResult.exitCode !== 0) {
			throw new Error(
				`render-system --tool-prompts 失败：${safe(toolsResult.stderr || toolsResult.stdout).slice(-800)}`,
			);
		}
		const prompt = promptResult.stdout.trimEnd();
		const tools = parseToolNames(toolsResult.stdout);
		await Bun.write(path.join(outputDirectory, `preflight-${label}.prompt.txt`), promptResult.stdout);
		await Bun.write(path.join(outputDirectory, `preflight-${label}.tools.txt`), toolsResult.stdout);
		progress(phases, `preflight-${label}`, "ok", started);
		return { observation: { label, projectRoot: cwd, prompt, tools, toolsText: toolsResult.stdout.trimEnd() } };
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);
		progress(phases, `preflight-${label}`, "failed", started, failure);
		return {
			observation: {
				label,
				projectRoot: path.join(outputDirectory, "missing-preflight-project"),
				prompt: "",
				tools: [],
				toolsText: "",
			},
			failure: `${label}：${safe(failure)}`,
		};
	}
}

async function runPreflight(
	normalized: NormalizedContextRun,
	outputDirectory: string,
	t: Pick<Context, "signal"> | undefined,
	installed: string | undefined,
	phases: PhaseRecord[],
): Promise<PreflightResult> {
	const parserSelfTest = validateJournalParser();
	const started = performance.now();
	const baseline = await renderPreflightSide(normalized, "baseline", outputDirectory, t, installed, phases);
	const candidate = await renderPreflightSide(normalized, "candidate", outputDirectory, t, installed, phases);
	const failures = [baseline.failure, candidate.failure].filter((item): item is string => Boolean(item));
	const result = evaluatePreflight(normalized, baseline.observation, candidate.observation, parserSelfTest, failures);
	progress(
		phases,
		"preflight",
		result.ok ? "ok" : "failed",
		started,
		result.ok ? undefined : `${result.failures.length} 项失败`,
	);
	return result;
}

async function collectSide(
	result: SideResult,
	side: NormalizedSide,
	normalized: NormalizedContextRun,
	score?: ScoreInput,
) {
	const { journal, project } = result;
	const parsed = await readContextJournal(journal);
	const bytes = journal
		? Number(
				await Bun.file(path.join(path.dirname(journal), "first-request.bytes"))
					.text()
					.catch(() => ""),
			)
		: 0;
	let fileError: string | undefined;
	const fileChanges = project
		? await compareProjectFiles(project, side.files).catch(error => {
				fileError = safe(String(error));
				return [];
			})
		: [];
	const evidence = analyzeContextEvidence(parsed, {
		task: normalized.task,
		requestedModel: normalized.model,
		expectedSessionId: result.id,
		requestBytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined,
		elapsedMs: result.elapsedMs,
		exitCode: result.exitCode,
		fileChanges,
	});
	result.evidence = evidence;
	if (fileError) {
		evidence.gaps.push(`采集项目文件变动失败：${fileError}`);
		result.evidenceError = fileError;
	} else if (project && !result.error) {
		result.score = await scoreSide(score, side.files, project, evidence);
	}
}

async function launchSide(
	label: NormalizedSide["label"],
	normalized: NormalizedContextRun,
	outputDirectory: string,
	t: Pick<Context, "signal"> | undefined,
	installed: string | undefined,
	phases: PhaseRecord[],
	score: ScoreInput | undefined,
	onSideFailure?: () => void,
): Promise<SideResult> {
	const side = label === "baseline" ? normalized.baseline : normalized.candidate;
	const id = crypto.randomUUID();
	const started = performance.now();
	let command: string[] = [];
	const destination = path.join(outputDirectory, label);
	let env: Record<string, string> | undefined;
	let cwd: string | undefined;
	let sideDir: string | undefined;
	let temp: TempDir | undefined;
	let sessionPhase: PhaseRecord | undefined;
	const baseResult: SideResult = {
		label,
		command,
		id,
		project: null,
		elapsedMs: 0,
		journal: null,
		exitCode: null,
		evidence: null,
		stdoutPath: null,
		stderrPath: null,
	};
	try {
		t?.signal?.throwIfAborted();
		temp = await TempDir.create("omp-context-side-");
		const dir = temp.path();
		sideDir = dir;
		const timeout = AbortSignal.timeout(300_000);
		const signal = t?.signal ? AbortSignal.any([t.signal, timeout]) : timeout;
		const prepared = await prepareSide(dir, side, normalized, signal);
		env = prepared.env;
		cwd = prepared.cwd;
		const args = prepared.args;
		const preload = await writeVariantPreload(dir, side.source);
		command = launchCommand(side, normalized, preload, installed);
		baseResult.command = [...command, ...args, "--session-id", id, "--no-title", "--print", "--", normalized.task];
		sessionPhase = progress(phases, `session-${label}`, "running", started);
		const start = performance.now();
		let result: ExecResult | undefined;
		let execError: string | undefined;
		try {
			result = await exec(baseResult.command, {
				cwd: root,
				env,
				signal,
				allowNonZero: true,
				allowAbort: true,
				stderr: "full",
			});
		} catch (error) {
			if (t?.signal?.aborted) throw error;
			execError = error instanceof Error ? error.message : String(error);
		}
		const elapsedMs = Math.round(performance.now() - start);
		baseResult.elapsedMs = elapsedMs;
		baseResult.exitCode = result?.exitCode ?? null;
		if (execError || signal.aborted || result?.exitCode !== 0) onSideFailure?.();
		if (t?.signal?.aborted) t.signal.throwIfAborted();
		await fs.mkdir(destination, { recursive: true });
		const project = path.join(destination, "project");
		const sessions = path.join(destination, "sessions");
		let sessionMoveError: string | undefined;
		if (cwd) {
			await fs.rename(cwd, project);
			baseResult.project = project;
		}
		let journalFile: string | undefined;
		if (sideDir) {
			const sourceSessions = modelSessionDirectory({ dir: sideDir });
			try {
				const [found] = new Bun.Glob(`*_${id}.jsonl`).scanSync({ cwd: sourceSessions });
				journalFile = found;
				if (found && !execError && result?.exitCode === 0 && !signal.aborted) {
					await Bun.write(
						path.join(destination, "exit.json"),
						JSON.stringify({
							id,
							command: baseResult.command,
							elapsedMs,
							exitCode: result.exitCode,
							journalFile: found,
						}),
					);
				}
				await fs.rename(sourceSessions, sessions);
			} catch (error) {
				sessionMoveError = error instanceof Error ? error.message : String(error);
			}
		}
		const journal = journalFile ? path.join(sessions, journalFile) : null;
		baseResult.journal = journal;
		if (result) {
			const stdoutPath = path.join(destination, "stdout.txt");
			const stderrPath = path.join(destination, "stderr.txt");
			await Bun.write(stdoutPath, result.stdout);
			await Bun.write(stderrPath, result.stderr);
			baseResult.stdoutPath = stdoutPath;
			baseResult.stderrPath = stderrPath;
		}
		if (execError || signal.aborted || result?.exitCode !== 0 || !journal) {
			if (execError) baseResult.error = safe(execError).slice(-800);
			else if (signal.aborted) baseResult.error = "超时";
			else if (!journal) baseResult.error = "未生成会话文件";
			else baseResult.error = safe(result?.stderr || result?.stdout || "").slice(-800);
		}
		if (baseResult.error) onSideFailure?.();
		try {
			await collectSide(baseResult, side, normalized, score);
			if (sessionMoveError) baseResult.evidence?.gaps.push(`收集会话记录失败：${safe(sessionMoveError)}`);
		} catch (error) {
			baseResult.evidenceError = error instanceof Error ? error.message : String(error);
		}
		if (!sideComplete(baseResult)) onSideFailure?.();
		const failure = baseResult.error ?? baseResult.evidenceError;
		progress(phases, `collect-${label}`, failure ? "failed" : "ok", started, failure);
		if (sessionPhase) {
			sessionPhase.status = failure ? "failed" : "ok";
			sessionPhase.elapsedMs = Math.round(performance.now() - started);
		}
	} catch (error) {
		if (t?.signal?.aborted) throw error;
		onSideFailure?.();
		baseResult.error = safe(error instanceof Error ? error.message : String(error)).slice(-800);
		if (sessionPhase) {
			sessionPhase.status = "failed";
			sessionPhase.elapsedMs = Math.round(performance.now() - started);
			sessionPhase.detail = baseResult.error;
			process.stderr.write(
				`[jch-context] session-${label}: failed (${baseResult.error}) ${sessionPhase.elapsedMs}ms\n`,
			);
		} else {
			progress(phases, `session-${label}`, "failed", started, baseResult.error);
		}
	} finally {
		if (temp) await temp.remove().catch(() => undefined);
	}
	return baseResult;
}

/** Launch an isolated comparison pair, preflighting offline and returning structured evidence. */
export async function launchContextPair(
	input: ContextRunInput,
	t?: Pick<Context, "signal" | "block">,
	options: { outputDirectory?: string; parallel?: boolean; onSideFailure?: () => void } = {},
): Promise<ContextPairResult> {
	const normalized = await normalizeContextInput(input, root);
	validateScore(input.score, normalized.baseline.files);
	validateScore(input.score, normalized.candidate.files);
	let installed: string | undefined;
	if (normalized.mode === "version") installed = await findInstalledOmp(t?.block);
	const directory = options.outputDirectory ?? (await TempDir.create("omp-context-pair-")).path();
	if (options.outputDirectory) await fs.mkdir(directory, { recursive: true });
	const phases: PhaseRecord[] = [];
	const notes: string[] = [];
	let preflight: PreflightResult;
	const started = performance.now();
	try {
		preflight = await runPreflight(normalized, directory, t, installed, phases);
	} catch (error) {
		if (t?.signal?.aborted) throw error;
		const failure = safe(error instanceof Error ? error.message : String(error)).slice(-800);
		progress(phases, "preflight", "failed", started, failure);
		preflight = {
			ok: false,
			failures: [`预检无法完成：${failure}`],
			baseline: {
				label: "baseline",
				promptChars: 0,
				instructionCount: null,
				instructionAtStart: null,
				instructionInFile: null,
				tools: [],
				projectRules: [],
				skillsLoaded: false,
				failures: [],
			},
			candidate: {
				label: "candidate",
				promptChars: 0,
				instructionCount: null,
				instructionAtStart: null,
				instructionInFile: null,
				tools: [],
				projectRules: [],
				skillsLoaded: false,
				failures: [],
			},
			parserSelfTest: validateJournalParser(),
		};
	}
	const base: ContextPairResult = {
		mode: normalized.mode,
		model: normalized.model,
		directory,
		status: preflight.ok ? "ready" : "preflight-failed",
		requiresUserDecision: false,
		preflight,
		variable: normalized.variable,
		baseline: null,
		candidate: null,
		phases,
		notes,
	};
	if (!preflight.ok) {
		notes.push("离线校验未通过，未启动真实会话；修正输入或环境后重试。");
		return base;
	}
	if (options.parallel) await Bun.write(path.join(directory, "preflight.json"), JSON.stringify(base));
	const launch = (label: NormalizedSide["label"]) =>
		launchSide(label, normalized, directory, t, installed, phases, input.score, options.onSideFailure);
	const [baseline, candidate] = options.parallel
		? await Promise.all([launch("baseline"), launch("candidate")])
		: [await launch("baseline"), await launch("candidate")];
	return finishPair(base, baseline, candidate);
}

function sideComplete(side: SideResult) {
	return (
		side.exitCode === 0 &&
		side.journal !== null &&
		side.error === undefined &&
		side.evidenceError === undefined &&
		side.evidence?.sessionId === side.id &&
		side.evidence.model.actual.length > 0 &&
		side.evidence.input.taskMatched === true &&
		side.evidence.model.fallback !== true &&
		side.evidence.finalAnswer !== null
	);
}

function finishPair(base: ContextPairResult, baseline: SideResult, candidate: SideResult): ContextPairResult {
	base.baseline = baseline;
	base.candidate = candidate;
	const { notes } = base;
	const allOk = sideComplete(baseline) && sideComplete(candidate);
	if (baseline.evidence?.requestBytes == null || candidate.evidence?.requestBytes == null) {
		notes.push("首轮请求字节数未记录的一侧以 null 表示；安装版对照或不支持的传输方式不估算。");
	}
	base.status = allOk ? "ready" : sideComplete(baseline) || sideComplete(candidate) ? "partial" : "failed";
	base.requiresUserDecision = !allOk;
	if (!allOk) {
		notes.push(
			"已有会话记录已尽量解析并保留在临时目录；不自动补跑。如确需额外真实会话，请先向用户说明原因并取得明确同意。",
		);
	}
	return base;
}

/** Only successful exits with both archived projects and matching journals are recoverable. */
export async function recoverContextPair(input: ContextRunInput, directory: string): Promise<ContextPairResult | null> {
	const file = Bun.file(path.join(directory, "preflight.json"));
	if (!(await file.exists())) return null;
	const base: ContextPairResult | null = await file.json().catch(() => null);
	const normalized = await normalizeContextInput(input, root);
	if (
		!base?.preflight?.ok ||
		base.directory !== directory ||
		base.mode !== normalized.mode ||
		base.model !== normalized.model
	)
		return null;
	const recovered: SideResult[] = [];
	for (const label of ["baseline", "candidate"] as const) {
		const dir = path.join(directory, label);
		const exit = Bun.file(path.join(dir, "exit.json"));
		if (!(await exit.exists())) return null;
		const checkpoint = await exit.json().catch(() => null);
		if (!checkpoint) return null;
		const { id, command, elapsedMs, exitCode, journalFile } = checkpoint;
		if (
			exitCode !== 0 ||
			!id ||
			!Number.isFinite(elapsedMs) ||
			!journalFile?.endsWith(`_${id}.jsonl`) ||
			path.basename(journalFile) !== journalFile ||
			command?.at(-1) !== normalized.task
		)
			return null;
		const project = path.join(dir, "project");
		const journal = path.join(dir, "sessions", journalFile);
		if (!(await Bun.file(journal).exists()) || !(await fs.stat(project).catch(() => null))?.isDirectory())
			return null;
		const output = async (name: string) =>
			(await Bun.file(path.join(dir, name)).exists()) ? path.join(dir, name) : null;
		recovered.push({
			id,
			command,
			elapsedMs,
			label,
			exitCode,
			project,
			journal,
			evidence: null,
			stdoutPath: await output("stdout.txt"),
			stderrPath: await output("stderr.txt"),
		});
	}
	for (const side of recovered) {
		await collectSide(side, normalized[side.label], normalized, input.score);
		if (!sideComplete(side) || side.evidence?.gaps.some(gap => /会话文件|行无法解析|行不是对象/.test(gap)))
			return null;
	}
	base.notes.push("从两侧已有退出记录和会话恢复，未追加模型调用。");
	return finishPair(base, recovered[0]!, recovered[1]!);
}

if (import.meta.main) {
	try {
		const input = (await Bun.stdin.json()) as ContextRunInput | BatchInput;
		const outputDirectory = process.env.JCH_CONTEXT_OUTPUT_DIR;
		if (outputDirectory && (await fs.readdir(outputDirectory)).length) throw new Error("验收输出目录必须为空");
		const pair =
			input.mode === "batch"
				? await launchContextBatch(input, undefined, outputDirectory)
				: await launchContextPair(input, undefined, { outputDirectory });
		console.log(JSON.stringify(pair, null, 2));
		if (pair.status !== "ready") process.exitCode = 1;
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
