import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { freeModel } from "../e2e/helpers/model";
import { type ContextSessionEvidence, type ContextToolCall, contentDigest } from "./jch-context-evidence";
import type { ContextPairResult } from "./jch-context-run";

export type ScoreInput = {
	tool?: string;
	targets?: string[];
	expected?: Record<string, string>;
	tests?: string[];
	testSource?: boolean;
};

export interface ContextScore {
	tool: {
		name: string;
		calls: number;
		firstSuccess: boolean | null;
		firstSuccessAt: number | null;
		success: boolean | null;
		errors: number | null;
		retries: number | null;
		bypassed: boolean | null;
	} | null;
	expected: Record<string, boolean | null>;
	tests: { files: string[]; status: "passed" | "failed" | "blocked"; exitCode: number | null } | null;
	functional: boolean | null;
	/** False for metric-only experiments without a scoring plan. Older results omit it. */
	scoringDeclared?: boolean;
	fidelity: boolean | null;
	protectedChanges: string[];
	fullyMet: boolean | null;
	requestBytes: number | null;
	gaps: string[];
}

function relative(name: string): string {
	const normalized = name.replaceAll("\\", "/");
	if (
		normalized
			.split("/")
			.some(
				part =>
					!part ||
					part === "." ||
					part === ".." ||
					/[<>:"|?*\x00-\x1f]/.test(part) ||
					/[. ]$/.test(part) ||
					/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
			)
	)
		throw new Error(`评分路径必须是项目内的普通相对路径：${name}`);
	return normalized;
}

function pathKey(name: string): string {
	return process.platform === "win32" ? name.toLowerCase() : name;
}

function normalizeFiles(files: Record<string, string>): Map<string, { name: string; text: string }> {
	const result = new Map<string, { name: string; text: string }>();
	for (const [file, text] of Object.entries(files)) {
		const name = relative(file);
		const key = pathKey(name);
		if (result.has(key) || typeof text !== "string") throw new Error(`评分文件必须是无重复的文本路径：${file}`);
		result.set(key, { name, text });
	}
	return result;
}

function paths(value: unknown, label: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some(name => typeof name !== "string")) {
		throw new Error(`${label}必须是相对路径数组`);
	}
	const result = value.map(relative);
	if (new Set(result.map(pathKey)).size !== result.length) throw new Error(`${label}含重复路径`);
	return result;
}

interface ScorePlan {
	initial: Map<string, { name: string; text: string }>;
	expected: Map<string, { name: string; text: string }>;
	targets: Map<string, string>;
	tests: string[];
	testSource: boolean;
}

function scorePlan(input: ScoreInput | undefined, files: Record<string, string>): ScorePlan {
	if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
		throw new Error("score 必须是对象");
	}
	if (input?.tool !== undefined && (typeof input.tool !== "string" || !/^[\w.-]+$/.test(input.tool))) {
		throw new Error("score.tool 必须是非空工具名");
	}
	if (
		input?.expected !== undefined &&
		(!input.expected || typeof input.expected !== "object" || Array.isArray(input.expected))
	) {
		throw new Error("score.expected 必须是路径到预期文本的映射");
	}
	const initial = normalizeFiles(files);
	const expected = normalizeFiles(input?.expected ?? {});
	const targets = new Map(paths(input?.targets, "score.targets").map(name => [pathKey(name), name]));
	for (const [key, { name }] of expected) targets.set(key, name);
	const tests = paths(input?.tests, "score.tests");
	for (const name of tests) {
		if (
			!initial.has(pathKey(name)) ||
			!/(?:^|[._-])(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/.test(path.posix.basename(name))
		) {
			throw new Error(`score.tests 只能指定可信初始文件中的 Bun 测试文件：${name}`);
		}
		if (targets.has(pathKey(name))) throw new Error(`原测试文件不能同时是评分目标：${name}`);
	}
	if (input?.testSource !== undefined && typeof input.testSource !== "boolean")
		throw new Error("score.testSource 必须是布尔值");
	return { initial, expected, targets, tests, testSource: input?.testSource === true };
}

export function validateScore(input: ScoreInput | undefined, files: Record<string, string>): void {
	scorePlan(input, files);
}

interface ProjectEntry {
	name: string;
	regular: boolean;
	directory: boolean;
}

async function projectEntries(root: string, prefix = ""): Promise<ProjectEntry[]> {
	const entries: ProjectEntry[] = [];
	for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
		const name = path.posix.join(prefix, entry.name);
		entries.push({ name, regular: entry.isFile(), directory: entry.isDirectory() });
		if (entry.isDirectory()) entries.push(...(await projectEntries(root, name)));
	}
	return entries;
}

function all(values: Array<boolean | null>): boolean | null {
	if (values.includes(false)) return false;
	return values.length > 0 && !values.includes(null) ? true : null;
}

// Isolated test copies are not an OS sandbox. Executable fixture changes require explicit opt-in.
const dataTarget = /\.(?:json|jsonl|md|txt|csv|tsv|yaml|yml|xml|log)$/i;

const incompleteJournal = /(?:JSON|会话头|会话文件|行无法解析|行不是对象)/i;

async function runOriginalTests(
	{ initial, targets, tests, testSource }: ScorePlan,
	final: ReadonlyMap<string, Buffer | null>,
	gaps: string[],
): Promise<ContextScore["tests"]> {
	if (!tests.length) return null;
	const blocked = { files: tests, status: "blocked" as const, exitCode: null };
	const unsafe = [...targets.values()].find(
		name =>
			(!dataTarget.test(name) && !(testSource && /\.[cm]?[jt]sx?$/i.test(name))) ||
			/(?:^|\/)(?:node_modules|\.git)(?:\/|$)/i.test(name) ||
			/(?:^|\/)(?:package|tsconfig(?:\.[^/]*)?|jsconfig(?:\.[^/]*)?)\.json$/i.test(name),
	);
	if (unsafe) {
		gaps.push(`未授权执行目标源码或目标为不支持的文件、运行时配置：${unsafe}`);
		return blocked;
	}
	let dir: string | undefined;
	try {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-context-score-"));
		const cwd = path.join(dir, "project");
		const home = path.join(dir, "home");
		const temp = path.join(dir, "tmp");
		await Promise.all([cwd, home, temp].map(folder => fs.mkdir(folder)));
		for (const key of new Set([...initial.keys(), ...targets.keys()])) {
			const name = initial.get(key)?.name ?? targets.get(key)!;
			const bytes = targets.has(key) ? final.get(key) : initial.get(key)?.text;
			if (bytes === null || bytes === undefined) continue;
			const destination = path.join(cwd, name);
			await fs.mkdir(path.dirname(destination), { recursive: true });
			await fs.writeFile(destination, bytes);
		}
		const env: Record<string, string> = {};
		for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
			const value = process.env[key];
			if (value) env[key] = value;
		}
		Object.assign(env, {
			PATH: path.dirname(process.execPath),
			HOME: home,
			USERPROFILE: home,
			APPDATA: home,
			LOCALAPPDATA: home,
			XDG_CONFIG_HOME: home,
			XDG_CACHE_HOME: home,
			XDG_DATA_HOME: home,
			XDG_STATE_HOME: home,
			TMPDIR: temp,
			TEMP: temp,
			TMP: temp,
			OMP_CONFIG_ROOT: home,
			OMP_DAEMON_DEFAULT_DIR: path.join(dir, "daemon"),
			OMP_OFFLINE: "1",
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		});
		const config = path.join(dir, "bunfig.toml");
		const list = path.join(dir, "tests.txt");
		const report = path.join(dir, "results.xml");
		await fs.writeFile(config, "");
		await fs.writeFile(list, tests.map(name => path.join(cwd, initial.get(pathKey(name))!.name)).join("\n"));
		const signal = AbortSignal.timeout(30_000);
		const child = Bun.spawn(
			[
				process.execPath,
				"test",
				`--config=${config}`,
				"--no-env-file",
				"--no-install",
				"--no-orphans",
				`--files-from=${list}`,
				"--reporter=junit",
				`--reporter-outfile=${report}`,
			],
			{ cwd, env, signal, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
		);
		const exitCode = await child.exited;
		if (signal.aborted || child.signalCode) {
			gaps.push("原测试复测超时或中止");
			return blocked;
		}
		if (exitCode !== 0) return { files: tests, status: "failed", exitCode };
		const totals = /<testsuites\b([^>]*)>/.exec(await fs.readFile(report, "utf8"))?.[1];
		const total = Number(/\btests="(\d+)"/.exec(totals ?? "")?.[1]);
		const skipped = Number(/\bskipped="(\d+)"/.exec(totals ?? "")?.[1]);
		if (!Number.isFinite(total) || !Number.isFinite(skipped) || total <= skipped) {
			gaps.push("Bun 未记录执行任何原测试");
			return blocked;
		}
		return { files: tests, status: "passed", exitCode };
	} catch {
		gaps.push("无法准备或执行隔离的原测试");
		return blocked;
	} finally {
		if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => gaps.push("无法清理原测试的临时目录"));
	}
}

function toolScore(
	name: string,
	plan: ScorePlan,
	final: ReadonlyMap<string, Buffer | null>,
	evidence: ContextSessionEvidence,
	functional: boolean | null,
	gaps: string[],
): NonNullable<ContextScore["tool"]> {
	const calls = evidence.toolCalls.filter(
		call => call.name === name || (name === "edit" && call.name === "apply_patch"),
	);
	const completeCalls = calls.every(call => call.error !== null);
	const ambiguousRetry = calls.some(
		(call, index) =>
			call.error === true &&
			calls
				.slice(index + 1)
				.some(
					later =>
						(!call.operation || !later.operation) &&
						(call.turn === undefined || later.turn === undefined || later.turn > call.turn),
				),
	);
	const completeSession =
		evidence.exitCode === 0 &&
		evidence.finalAnswer !== null &&
		evidence.input.taskMatched === true &&
		!evidence.gaps.some(gap => incompleteJournal.test(gap));

	// A tool can return successfully without touching the target, or its result can
	// be replaced by another tool. Credit only a recorded effect matching the final
	// target, not an unrelated successful invocation.
	const targets =
		name === "read"
			? [...(plan.targets.size ? plan.targets : plan.initial).keys()]
			: [...plan.targets.keys()].filter(key => {
					const before = plan.initial.get(key)?.text;
					const expected = plan.expected.get(key);
					if (expected) return expected.text !== before;
					const bytes = final.get(key);
					return (
						bytes === undefined ||
						(bytes === null ? before !== undefined : before === undefined || !bytes.equals(Buffer.from(before)))
					);
				});
	function proves(call: ContextToolCall, target: string): boolean | null {
		if (call.error !== false || call.noop) return call.error === true || call.noop ? false : null;
		if (name === "read") return call.paths?.length ? call.paths.some(file => pathKey(file) === target) : null;
		const effects = call.effects?.filter(effect => pathKey(effect.path) === target);
		if (!effects?.length)
			return call.paths?.length && !call.paths.some(name => pathKey(name) === target) ? false : null;
		const bytes = final.get(target);
		if (bytes === undefined) return null;
		const expected = plan.expected.get(target);
		if (expected && (bytes === null || !bytes.equals(Buffer.from(expected.text)))) return false;
		const after = bytes === null ? null : contentDigest(bytes);
		const states = effects.map(effect => {
			if (effect.after === undefined) return null;
			const before = plan.initial.get(target)?.text;
			if (effect.after !== after) return false;
			if (effect.before !== undefined) return effect.before !== after;
			if (call.name !== "write") return null;
			return before === undefined ? after !== null : after !== contentDigest(before);
		});
		if (!states.includes(true)) return states.includes(null) ? null : false;
		const callIndex = evidence.toolCalls.indexOf(call);
		for (const [index, later] of evidence.toolCalls.entries()) {
			if (later === call || later.noop) continue;
			const parallel = call.turn !== undefined && later.turn === call.turn;
			if (!parallel && index < callIndex) continue;
			if (["bash", "eval", "task"].includes(later.name) && call.name !== later.name) return null;
			if (later.name !== "write" || call.name === "write") continue;
			if (later.paths?.length && !later.paths.some(name => pathKey(name) === target)) continue;
			return !parallel &&
				later.error === false &&
				later.effects?.some(effect => pathKey(effect.path) === target && effect.after !== undefined)
				? false
				: null;
		}
		return true;
	}
	function any(values: Array<boolean | null>): boolean | null {
		return values.includes(true) ? true : values.includes(null) ? null : false;
	}
	const firstResults = calls.map(call =>
		call.error === true ? false : targets.length ? any(targets.map(target => proves(call, target))) : null,
	);
	const success = !completeSession
		? null
		: !calls.length
			? false
			: !targets.length
				? calls.every(call => call.error === true)
					? false
					: null
				: all(targets.map(target => any(calls.map(call => proves(call, target)))));
	const firstSuccessIndex = firstResults.indexOf(true);
	if (!completeCalls) gaps.push(`指定工具有调用但未记录结果：${name}`);
	if (ambiguousRetry) gaps.push(`缺少指定工具的操作参数，无法确认重试次数：${name}`);
	if (completeSession && success === null) gaps.push(`无法确认指定工具完成目标操作：${name}`);
	return {
		name,
		calls: calls.length,
		firstSuccess: completeSession ? (calls.length ? firstResults[0]! : false) : null,
		firstSuccessAt:
			completeSession &&
			firstSuccessIndex >= 0 &&
			firstResults.slice(0, firstSuccessIndex).every(value => value === false)
				? firstSuccessIndex + 1
				: null,
		success,
		errors: completeCalls && completeSession ? calls.filter(call => call.error === true).length : null,
		retries:
			completeCalls && completeSession && !ambiguousRetry ? calls.filter(call => call.retry === true).length : null,
		bypassed: success === true ? false : success === false && functional === true ? true : null,
	};
}

export async function scoreSide(
	input: ScoreInput | undefined,
	files: Record<string, string>,
	project: string,
	evidence: ContextSessionEvidence,
): Promise<ContextScore> {
	const plan = scorePlan(input, files);
	const { initial, targets } = plan;
	const scoringDeclared = Boolean(input?.tool || input?.targets || targets.size || plan.tests.length);
	const gaps: string[] = [];
	const protectedChanges = new Set<string>();
	const final = new Map<string, Buffer | null>();
	let observed = true;
	try {
		if (scoringDeclared && !(await fs.lstat(project)).isDirectory()) throw new Error("not a project directory");
		const entries = scoringDeclared ? await projectEntries(project) : [];
		const current = new Set<string>();
		for (const { name, regular, directory } of entries) {
			const key = pathKey(name);
			current.add(key);
			const before = initial.get(key);
			const target = targets.has(key);
			if (directory && !target && !before) continue;
			const file = path.join(project, name);
			if (!regular || ((target || before) && (await fs.lstat(file)).nlink !== 1)) {
				protectedChanges.add(name);
				if (target) gaps.push(`目标不是可核对的普通文件：${name}`);
				continue;
			}
			if (target) final.set(key, await fs.readFile(file));
			else if (!before || !Buffer.from(before.text).equals(await fs.readFile(file))) protectedChanges.add(name);
		}
		for (const [key, { name }] of initial) {
			if (scoringDeclared && !current.has(key) && !targets.has(key)) protectedChanges.add(name);
		}
		for (const key of targets.keys()) if (!current.has(key)) final.set(key, null);
	} catch {
		observed = false;
		gaps.push("无法完整核对会话项目的最终文件");
	}
	const expected = Object.fromEntries(
		[...plan.expected].map(([key, { name, text }]) => {
			const bytes = final.get(key);
			return [name, bytes === undefined ? null : bytes !== null && Buffer.from(text).equals(bytes)] as const;
		}),
	);
	const onlyUnapprovedChanges = plan.tests.length > 0 && targets.size === 0 && protectedChanges.size !== 0;
	if (onlyUnapprovedChanges) gaps.push("未声明测试目标，不能把初始项目的测试结果当作改动后的结果");
	const tests =
		!observed || onlyUnapprovedChanges || [...targets.keys()].some(key => !final.has(key))
			? plan.tests.length
				? { files: plan.tests, status: "blocked" as const, exitCode: null }
				: null
			: await runOriginalTests(plan, final, gaps);
	const criteria = Object.values(expected);
	if (tests) criteria.push(tests.status === "blocked" ? null : tests.status === "passed");
	const functional = all(criteria);
	const fidelity = protectedChanges.size !== 0 ? false : scoringDeclared && observed ? true : null;
	const tool = input?.tool ? toolScore(input.tool, plan, final, evidence, functional, gaps) : null;
	const required = [...criteria, ...(tool ? [tool.success] : [])];
	const requestBytes = numeric(evidence.requestBytes);
	if (requestBytes === null) gaps.push("未记录首轮实际请求字节数");
	return {
		tool,
		expected,
		tests,
		functional,
		scoringDeclared,
		fidelity,
		protectedChanges: [...protectedChanges].sort(),
		fullyMet: required.length ? all([...required, fidelity]) : null,
		requestBytes,
		gaps,
	};
}

const usageFields = ["input", "output", "cacheRead", "cacheWrite", "reasoningTokens", "totalTokens"] as const;
const qualityFields = ["functional", "fidelity", "firstToolSuccess", "toolSuccess", "bypassed", "fullyMet"] as const;
const metricFields = ["elapsedMs", "requestBytes", "toolErrors", "toolRetries", ...usageFields] as const;

type Side = NonNullable<ContextPairResult["baseline"]>;

function numeric(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function metrics(side: Side) {
	const usage = side.evidence?.usage;
	return {
		elapsedMs: numeric(side.elapsedMs),
		requestBytes: numeric(side.evidence?.requestBytes),
		toolErrors: numeric(side.score?.tool?.errors),
		toolRetries: numeric(side.score?.tool?.retries),
		...Object.fromEntries(
			usageFields.map(field => [field, usage?.missingFields.includes(field) ? null : numeric(usage?.[field])]),
		),
	} as Record<(typeof metricFields)[number], number | null>;
}

function quality(score: ContextScore) {
	return {
		functional: score.functional,
		fidelity: score.fidelity,
		firstToolSuccess: score.tool?.firstSuccess ?? null,
		toolSuccess: score.tool?.success ?? null,
		bypassed: score.tool?.bypassed ?? null,
		fullyMet: score.fullyMet,
	};
}

function distribution(values: number[]) {
	values.sort((a, b) => a - b);
	const count = values.length;
	const middle = Math.floor(count / 2);
	return {
		count,
		mean: count ? values.reduce((sum, value) => sum + value, 0) / count : null,
		median: !count ? null : count % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2,
	};
}

/** Summarize one comparison group. Aggregate each metric only over pairs with both values. */
export function summarizePairs(pairs: ContextPairResult[]) {
	const valid: Array<{ index: number; baseline: Side; candidate: Side }> = [];
	const excluded: Array<{ index: number; reasons: string[] }> = [];
	const models = pairs.map((pair, index) => ({
		index,
		requested: pair.model,
		baseline: pair.baseline?.evidence?.model ?? null,
		candidate: pair.candidate?.evidence?.model ?? null,
	}));
	for (const [index, pair] of pairs.entries()) {
		const reasons: string[] = [];
		if (pair.status !== "ready") reasons.push(`配对未完成：${pair.status}`);
		for (const label of ["baseline", "candidate"] as const) {
			const side = pair[label];
			const evidence = side?.evidence;
			if (
				!side ||
				!evidence ||
				!side.score ||
				side.error ||
				side.evidenceError ||
				side.exitCode !== 0 ||
				evidence.sessionId !== side.id ||
				evidence.input.taskMatched !== true ||
				evidence.finalAnswer === null ||
				evidence.gaps.some(gap => incompleteJournal.test(gap)) ||
				(side.score.scoringDeclared !== false && side.score.fidelity === null) ||
				Object.values(side.score.expected).includes(null) ||
				side.score.tests?.status === "blocked" ||
				(side.score.tool &&
					(side.score.tool.firstSuccess === null ||
						side.score.tool.errors === null ||
						side.score.tool.success === null))
			) {
				reasons.push(`${label} 缺少可比的评分或会话证据`);
			}
			if (!evidence || evidence.model.actual.length === 0) reasons.push(`${label} 实际模型未记录`);
			else if (
				evidence.model.actual.length !== 1 ||
				(evidence.model.actual[0] !== pair.model &&
					!(
						pair.model === freeModel &&
						evidence.model.actual[0]?.startsWith("opencode-go/") &&
						evidence.model.routes.length &&
						evidence.model.routes.every(route => route.model === freeModel && !route.fallback)
					))
			) {
				reasons.push(`${label} 实际模型与指定模型不一致`);
			}
			if (evidence?.model.fallback !== false) reasons.push(`${label} 已回退或未记录回退状态`);
		}
		if (pair.baseline?.evidence?.model.actual[0] !== pair.candidate?.evidence?.model.actual[0]) {
			reasons.push("两侧实际模型不同");
		}
		if (reasons.length || !pair.baseline || !pair.candidate) excluded.push({ index, reasons });
		else valid.push({ index, baseline: pair.baseline, candidate: pair.candidate });
	}
	const observations = valid.map(({ index, baseline, candidate }) => ({
		index,
		baseline: { quality: quality(baseline.score!), metrics: metrics(baseline) },
		candidate: { quality: quality(candidate.score!), metrics: metrics(candidate) },
	}));
	const outcomes = { improved: 0, tied: 0, regressed: 0, mixed: 0, unavailable: 0 };
	for (const { baseline, candidate } of observations) {
		const deltas = qualityFields.flatMap(field => {
			const before = baseline.quality[field];
			const after = candidate.quality[field];
			return before === null || after === null
				? []
				: [(Number(after) - Number(before)) * (field === "bypassed" ? -1 : 1)];
		});
		const improved = deltas.some(delta => delta > 0);
		const regressed = deltas.some(delta => delta < 0);
		if (!deltas.length) outcomes.unavailable++;
		else if (improved && regressed) outcomes.mixed++;
		else if (regressed) outcomes.regressed++;
		else if (improved && candidate.quality.bypassed === true) outcomes.mixed++;
		else if (improved) outcomes.improved++;
		else outcomes.tied++;
	}
	return {
		sampleCount: pairs.length,
		validPairs: valid.length,
		excluded,
		models,
		outcomes,
		quality: Object.fromEntries(
			qualityFields.map(field => {
				const matched = observations.filter(
					pair => pair.baseline.quality[field] !== null && pair.candidate.quality[field] !== null,
				);
				return [
					field,
					{
						baseline: matched.filter(pair => pair.baseline.quality[field] === true).length,
						candidate: matched.filter(pair => pair.candidate.quality[field] === true).length,
						count: matched.length,
					},
				];
			}),
		),
		missingMetrics: observations.flatMap(({ index, baseline, candidate }) => {
			const fields = metricFields.filter(
				field => baseline.metrics[field] === null || candidate.metrics[field] === null,
			);
			return fields.length ? [{ index, fields }] : [];
		}),
		metrics: Object.fromEntries(
			metricFields.map(field => {
				const matched = observations.flatMap(({ baseline, candidate }) => {
					const before = baseline.metrics[field];
					const after = candidate.metrics[field];
					return before === null || after === null ? [] : [{ before, after }];
				});
				return [
					field,
					{
						baseline: distribution(matched.map(pair => pair.before)),
						candidate: distribution(matched.map(pair => pair.after)),
						delta: distribution(matched.map(pair => pair.after - pair.before)),
						missingPairs: valid.length - matched.length,
					},
				];
			}),
		),
	};
}
