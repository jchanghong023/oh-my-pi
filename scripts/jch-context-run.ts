import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exec, type ExecResult } from "@oh-my-pi/pi-utils/ptree";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { modelSessionDirectory, prepareContextRun } from "../e2e/helpers/model";
import { environment, safe } from "../e2e/helpers/runtime";
import type { Context } from "../e2e/helpers/suite";
import type { FileChange } from "./jch-context-evidence";
import { findInstalledOmp } from "./installed-omp";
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

interface SideResult {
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

interface ContextPairResult {
	mode: "version" | "variant";
	model: string;
	directory: string;
	status: "ready" | "preflight-failed" | "partial" | "failed";
	requiresUserDecision: boolean;
	preflight: PreflightResult;
	variable?: {
		name: string;
		text: string;
		changedProjectFiles: string[];
		changedSourcePaths: string[];
	};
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
	label: NormalizedSide["label"],
	normalized: NormalizedContextRun,
	preload: string | undefined,
	installed: string | undefined,
): string[] {
	if (normalized.mode === "version" && label === "baseline") {
		if (!installed) throw new Error("未找到安装版 omp.exe");
		return [installed];
	}
	if (normalized.mode === "variant") {
		return [process.execPath, ...(preload ? ["--preload", preload] : []), cliPath];
	}
	return [process.execPath, "dev"];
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
		const previewEnv = { ...env, PI_CONFIG_FILES: path.join(dir, "model-policy.yml") };
		const preload = await writeVariantPreload(dir, side.source);
		const base = previewCommand(label, normalized, preload, installed);
		const run = async (extra: string[]) => {
			try {
				const result = await exec([...base, "render-system", "-p", ...extra, "--model", normalized.model], {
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

async function launchSide(
	label: NormalizedSide["label"],
	normalized: NormalizedContextRun,
	outputDirectory: string,
	t: Pick<Context, "signal"> | undefined,
	installed: string | undefined,
	phases: PhaseRecord[],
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
		command = launchCommand(label, normalized, preload, installed);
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
		if (t?.signal?.aborted) t.signal.throwIfAborted();
		await fs.mkdir(destination, { recursive: true });
		const project = path.join(destination, "project");
		const sessions = path.join(destination, "sessions");
		let fileChanges: FileChange[] = [];
		let fileChangeError: string | undefined;
		let sessionMoveError: string | undefined;
		if (cwd) {
			try {
				fileChanges = await compareProjectFiles(cwd, side.files);
			} catch (error) {
				fileChangeError = error instanceof Error ? error.message : String(error);
			}
			await fs.rename(cwd, project);
			baseResult.project = project;
		}
		let journalFile: string | undefined;
		if (sideDir) {
			const sourceSessions = modelSessionDirectory({ dir: sideDir });
			try {
				const [found] = new Bun.Glob(`*_${id}.jsonl`).scanSync({ cwd: sourceSessions });
				journalFile = found;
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
		const parsed = await readContextJournal(journal);
		try {
			const evidence = analyzeContextEvidence(parsed, {
				task: normalized.task,
				requestedModel: normalized.model,
				expectedSessionId: id,
				elapsedMs,
				exitCode: baseResult.exitCode,
				fileChanges,
			});
			if (fileChangeError) evidence.gaps.push(`采集项目文件变动失败：${safe(fileChangeError)}`);
			if (sessionMoveError) evidence.gaps.push(`收集会话记录失败：${safe(sessionMoveError)}`);
			baseResult.evidence = evidence;
		} catch (error) {
			baseResult.evidenceError = error instanceof Error ? error.message : String(error);
		}
		progress(phases, `collect-${label}`, baseResult.error ? "failed" : "ok", started, baseResult.error);
		if (sessionPhase) {
			sessionPhase.status = baseResult.error ? "failed" : "ok";
			sessionPhase.elapsedMs = Math.round(performance.now() - started);
		}
	} catch (error) {
		if (t?.signal?.aborted) throw error;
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
): Promise<ContextPairResult> {
	const normalized = await normalizeContextInput(input, root);
	let installed: string | undefined;
	if (normalized.mode === "version") installed = await findInstalledOmp(t?.block);
	const output = await TempDir.create("omp-context-pair-");
	const phases: PhaseRecord[] = [];
	const notes: string[] = [];
	let preflight: PreflightResult;
	const started = performance.now();
	try {
		preflight = await runPreflight(normalized, output.path(), t, installed, phases);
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
		directory: output.path(),
		status: preflight.ok ? "ready" : "preflight-failed",
		requiresUserDecision: false,
		preflight,
		...(normalized.variable
			? {
					variable: {
						name: normalized.variable.name,
						text: normalized.variable.text,
						changedProjectFiles: normalized.variable.changedProjectFiles,
						changedSourcePaths: normalized.variable.changedSourcePaths,
					},
				}
			: {}),
		baseline: null,
		candidate: null,
		phases,
		notes,
	};
	if (!preflight.ok) {
		notes.push("离线校验未通过，未启动真实会话；修正输入或环境后重试。");
		return base;
	}
	const baseline = await launchSide("baseline", normalized, output.path(), t, installed, phases);
	const candidate = await launchSide("candidate", normalized, output.path(), t, installed, phases);
	base.baseline = baseline;
	base.candidate = candidate;
	const ok = (side: SideResult) =>
		side.exitCode === 0 &&
		side.journal !== null &&
		side.error === undefined &&
		side.evidenceError === undefined &&
		side.evidence?.sessionId === side.id &&
		side.evidence.model.actual.length > 0 &&
		side.evidence.finalAnswer !== null;
	const allOk = ok(baseline) && ok(candidate);
	base.status = allOk ? "ready" : ok(baseline) || ok(candidate) ? "partial" : "failed";
	base.requiresUserDecision = !allOk;
	if (!allOk) {
		notes.push(
			"已有会话记录已尽量解析并保留在临时目录；不自动补跑。如确需额外真实会话，请先向用户说明原因并取得明确同意。",
		);
	}
	return base;
}

if (import.meta.main) {
	try {
		const input = (await Bun.stdin.json()) as ContextRunInput;
		const pair = await launchContextPair(input);
		console.log(JSON.stringify(pair, null, 2));
		if (pair.status !== "ready") process.exitCode = 1;
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
