import * as fs from "node:fs/promises";
import * as path from "node:path";
import { freeModel } from "../e2e/helpers/model";

export interface VariantExpectation {
	/** Expected occurrences of `variable.text` in the rendered provider system prompt. */
	count?: number;
	/** Whether the rendered prompt starts with `variable.text` after leading whitespace. */
	atStart?: boolean;
	/** Relative project file whose rendered `<file>` block must contain `variable.text`. */
	inFile?: string;
	promptContains?: string[];
	promptExcludes?: string[];
	/** Tool names that must be active on this side. */
	tools?: string[];
}

export interface VariantSideInput {
	source?: Record<string, string>;
	files?: Record<string, string>;
	expect?: VariantExpectation;
}

export interface ContextRunInput {
	task: string;
	model?: string;
	files?: Record<string, string>;
	mode?: "version" | "variant";
	variable?: {
		name: string;
		text: string;
		baseline: VariantSideInput;
		candidate: VariantSideInput;
	};
}

export interface NormalizedSide {
	label: "baseline" | "candidate";
	files: Record<string, string>;
	source: Array<{ path: string; absolute: string; content: string }>;
	expect?: VariantExpectation;
}

export interface NormalizedContextRun {
	task: string;
	model: string;
	mode: "version" | "variant";
	baseline: NormalizedSide;
	candidate: NormalizedSide;
	variable?: {
		name: string;
		text: string;
		changedProjectFiles: string[];
		changedSourcePaths: string[];
	};
}

export interface PreflightSideObservation {
	label: "baseline" | "candidate";
	projectRoot: string;
	prompt: string;
	tools: string[];
	toolsText: string;
}

export interface PreflightSideResult {
	label: "baseline" | "candidate";
	promptChars: number;
	instructionCount: number | null;
	instructionAtStart: boolean | null;
	instructionInFile: boolean | null;
	tools: string[];
	projectRules: Array<{ path: string; loaded: boolean }>;
	skillsLoaded: boolean;
	failures: string[];
}

export interface PreflightResult {
	ok: boolean;
	failures: string[];
	baseline: PreflightSideResult;
	candidate: PreflightSideResult;
	comparison?: {
		canonicalPromptsEqual: boolean;
		toolDefinitionsEqual: boolean;
		toolSetsEqual: boolean;
		changedProjectFiles: string[];
		changedSourcePaths: string[];
	};
	parserSelfTest: { ok: boolean; failures: string[] };
}

const modelPattern = /^[\w.-]+\/[^\s,*?]+$/;

function relativeName(name: string, kind: string): string {
	if (typeof name !== "string" || !name.trim()) throw new Error(`${kind}路径不能为空`);
	const slash = name.replaceAll("\\", "/");
	if (path.posix.isAbsolute(slash) || /^[A-Za-z]:/.test(slash)) {
		throw new Error(`${kind}必须是相对路径：${name}`);
	}
	const normalized = path.posix.normalize(slash);
	if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
		throw new Error(`${kind}路径越界：${name}`);
	}
	return normalized;
}

function normalizeText(text: string): string {
	return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

async function normalizeSource(
	root: string,
	label: string,
	source: Record<string, string> | undefined,
): Promise<Array<{ path: string; absolute: string; content: string }>> {
	const realRoot = await fs.realpath(root);
	const result: Array<{ path: string; absolute: string; content: string }> = [];
	for (const [name, content] of Object.entries(source ?? {})) {
		const relative = relativeName(name, `${label} 源码覆盖`);
		if (typeof content !== "string") throw new Error(`${label} 源码覆盖必须是文本：${name}`);
		const absolute = path.resolve(root, relative);
		let real: string;
		try {
			real = await fs.realpath(absolute);
		} catch {
			throw new Error(`${label} 源码覆盖文件不存在：${name}`);
		}
		const relativeReal = path.relative(realRoot, real);
		if (relativeReal === ".." || relativeReal.startsWith(`..${path.sep}`) || path.isAbsolute(relativeReal)) {
			throw new Error(`${label} 源码覆盖越界：${name}`);
		}
		const stat = await fs.stat(real);
		if (!stat.isFile()) throw new Error(`${label} 源码覆盖必须是文件：${name}`);
		result.push({ path: relative, absolute, content });
	}
	return result;
}

function normalizeProjectFiles(files: Record<string, string> | undefined, kind: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, content] of Object.entries(files ?? {})) {
		const relative = relativeName(name, kind);
		if (typeof content !== "string") throw new Error(`${kind}必须是文本：${name}`);
		result[relative] = content;
	}
	return result;
}

function validateExpectation(label: string, expect: VariantExpectation | undefined): void {
	if (!expect || typeof expect !== "object") {
		throw new Error(`${label} 必须提供 expect，说明目标指令出现次数或位置`);
	}
	if (expect.count === undefined && expect.atStart === undefined && expect.inFile === undefined) {
		throw new Error(`${label} 的 expect 至少指定 count、atStart 或 inFile`);
	}
	if (expect.count !== undefined && (!Number.isInteger(expect.count) || expect.count < 0)) {
		throw new Error(`${label} 的 expect.count 必须是非负整数`);
	}
	if (expect.atStart !== undefined && typeof expect.atStart !== "boolean") {
		throw new Error(`${label} 的 expect.atStart 必须是布尔值`);
	}
	if (expect.inFile !== undefined) relativeName(expect.inFile, `${label} 的 expect.inFile`);
	for (const [key, values] of [
		["promptContains", expect.promptContains],
		["promptExcludes", expect.promptExcludes],
		["tools", expect.tools],
	] as const) {
		if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== "string"))) {
			throw new Error(`${label} 的 expect.${key} 必须是字符串数组`);
		}
	}
}

/** Normalize and validate the launcher input before creating any session or workspace. */
export async function normalizeContextInput(input: ContextRunInput, root: string): Promise<NormalizedContextRun> {
	if (!input || typeof input !== "object" || typeof input.task !== "string" || !input.task.trim()) {
		throw new Error("缺少实测任务");
	}
	const model = input.model ?? freeModel;
	if (typeof model !== "string" || !modelPattern.test(model)) throw new Error("请明确指定单个 provider/model");
	const mode = input.mode ?? "version";
	if (mode !== "version" && mode !== "variant") throw new Error(`未知实测模式：${String(mode)}`);
	const commonFiles = normalizeProjectFiles(input.files, "初始文件");
	if (mode === "version") {
		if (input.variable !== undefined) throw new Error('版本对照不接受 variable，请使用 mode: "variant"');
		const source = await normalizeSource(root, "baseline", undefined);
		return {
			task: input.task,
			model,
			mode,
			baseline: { label: "baseline", files: { ...commonFiles }, source },
			candidate: {
				label: "candidate",
				files: { ...commonFiles },
				source: await normalizeSource(root, "candidate", undefined),
			},
		};
	}
	const variable = input.variable;
	if (!variable || typeof variable !== "object") throw new Error("同版本对照必须提供 variable");
	if (typeof variable.name !== "string" || !variable.name.trim()) throw new Error("variable.name 不能为空");
	if (typeof variable.text !== "string" || !variable.text) throw new Error("variable.text 必须是非空目标指令原文");
	if (!variable.baseline || !variable.candidate) throw new Error("variable 必须包含 baseline 和 candidate 两套覆盖");
	validateExpectation("baseline", variable.baseline.expect);
	validateExpectation("candidate", variable.candidate.expect);
	const baseFiles = { ...commonFiles, ...normalizeProjectFiles(variable.baseline.files, "baseline 项目覆盖") };
	const candidateFiles = {
		...commonFiles,
		...normalizeProjectFiles(variable.candidate.files, "candidate 项目覆盖"),
	};
	const baseSource = await normalizeSource(root, "baseline", variable.baseline.source);
	const candidateSource = await normalizeSource(root, "candidate", variable.candidate.source);
	const fileNames = new Set([...Object.keys(baseFiles), ...Object.keys(candidateFiles)]);
	const changedProjectFiles = [...fileNames].filter(name => baseFiles[name] !== candidateFiles[name]).sort();
	const sourceNames = new Set([...baseSource.map(item => item.path), ...candidateSource.map(item => item.path)]);
	const changedSourcePaths: string[] = [];
	for (const name of [...sourceNames].sort()) {
		const base = baseSource.find(item => item.path === name);
		const candidate = candidateSource.find(item => item.path === name);
		if (base?.content === candidate?.content) continue;
		const original = await Bun.file(path.resolve(root, name)).text();
		if ((base?.content ?? original) !== (candidate?.content ?? original)) changedSourcePaths.push(name);
	}
	if (changedProjectFiles.length === 0 && changedSourcePaths.length === 0) {
		throw new Error("baseline 和 candidate 的变量覆盖完全相同，无法形成单变量对照");
	}
	return {
		task: input.task,
		model,
		mode,
		baseline: { label: "baseline", files: baseFiles, source: baseSource, expect: variable.baseline.expect },
		candidate: {
			label: "candidate",
			files: candidateFiles,
			source: candidateSource,
			expect: variable.candidate.expect,
		},
		variable: { name: variable.name, text: variable.text, changedProjectFiles, changedSourcePaths },
	};
}

function countOccurrences(text: string, needle: string): number {
	if (!needle) return 0;
	return text.split(needle).length - 1;
}

function renderedFileContains(prompt: string, projectRoot: string, relative: string, text: string): boolean {
	const expected = normalizeText(path.resolve(projectRoot, relative)).replaceAll("\\", "/").toLowerCase();
	const pattern = /<file path="([^"]+)">\n([\s\S]*?)<\/file>/g;
	for (const match of prompt.matchAll(pattern)) {
		const filePath = normalizeText(match[1]!).replaceAll("\\", "/").toLowerCase();
		if (filePath !== expected) continue;
		if (normalizeText(match[2]!).includes(text)) return true;
	}
	return false;
}

function inspectSide(observation: PreflightSideObservation, normalized: NormalizedContextRun): PreflightSideResult {
	const side = observation.label === "baseline" ? normalized.baseline : normalized.candidate;
	const prompt = normalizeText(observation.prompt);
	const text = normalized.variable ? normalizeText(normalized.variable.text) : "";
	const expect = side.expect;
	const failures: string[] = [];
	const instructionCount = normalized.variable ? countOccurrences(prompt, text) : null;
	const instructionAtStart = normalized.variable ? prompt.trimStart().startsWith(text) : null;
	const instructionInFile =
		normalized.variable && expect?.inFile
			? renderedFileContains(prompt, observation.projectRoot, expect.inFile, text)
			: normalized.variable
				? false
				: null;
	const projectRules = Object.entries(side.files)
		.filter(([name]) => name === "AGENTS.md" || name === ".omp/RULES.md")
		.map(([name, content]) => ({
			path: name,
			loaded: !content.trim() || prompt.includes(normalizeText(content).trim()),
		}));
	for (const rule of projectRules) {
		if (!rule.loaded) failures.push(`项目规则未加载：${rule.path}`);
	}
	const skillsLoaded = prompt.includes("<skills>") && prompt.includes("jch-fushu");
	if (!skillsLoaded) failures.push("技能目录未加载：缺少可用技能目录");
	const tools = [...new Set(observation.tools.filter(Boolean))];
	if (tools.length === 0) failures.push("工具列表为空，未读取活动工具定义");
	if (expect) {
		if (expect.count !== undefined && instructionCount !== expect.count) {
			failures.push(`目标指令出现 ${instructionCount} 次，预期 ${expect.count} 次`);
		}
		if (expect.atStart !== undefined && instructionAtStart !== expect.atStart) {
			failures.push(
				`目标指令${instructionAtStart ? "位于" : "不在"}提示词开头，预期${expect.atStart ? "位于" : "不在"}开头`,
			);
		}
		if (expect.inFile !== undefined && !instructionInFile) {
			failures.push(`目标指令未出现在项目文件 ${expect.inFile} 的渲染内容中`);
		}
		for (const needle of expect.promptContains ?? []) {
			if (!prompt.includes(normalizeText(needle))) failures.push(`提示词缺少：${needle}`);
		}
		for (const needle of expect.promptExcludes ?? []) {
			if (prompt.includes(normalizeText(needle))) failures.push(`提示词不应包含：${needle}`);
		}
		for (const tool of expect.tools ?? []) {
			if (!tools.includes(tool)) failures.push(`缺少必需工具：${tool}`);
		}
	}
	return {
		label: observation.label,
		promptChars: prompt.length,
		instructionCount,
		instructionAtStart,
		instructionInFile,
		tools,
		projectRules,
		skillsLoaded,
		failures,
	};
}

function firstDifference(left: string, right: string): string {
	const limit = Math.min(left.length, right.length);
	let index = 0;
	while (index < limit && left[index] === right[index]) index++;
	const start = Math.max(0, index - 60);
	return `@${index}: baseline=${JSON.stringify(left.slice(start, index + 120))} candidate=${JSON.stringify(
		right.slice(start, index + 120),
	)}`;
}

function canonicalPrompt(prompt: string, variableText: string, paths: readonly string[] = []): string {
	let text = normalizeText(prompt);
	const variants = [...paths]
		.flatMap(item => {
			const normalized = normalizeText(path.resolve(item));
			return [normalized, normalized.replaceAll("\\", "/"), normalized.replaceAll("/", "\\")];
		})
		.sort((left, right) => right.length - left.length);
	for (const variant of variants) text = text.replaceAll(variant, "<SIDE_ROOT>");
	return text
		.replaceAll(normalizeText(variableText), "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{2,}/g, "\n")
		.trim();
}

function sidePaths(observation: PreflightSideObservation): string[] {
	return [
		observation.projectRoot,
		path.dirname(observation.projectRoot),
		path.dirname(path.dirname(observation.projectRoot)),
	];
}

/** Validate both rendered observations against the normalized experiment contract. */
export function evaluatePreflight(
	normalized: NormalizedContextRun,
	baseline: PreflightSideObservation,
	candidate: PreflightSideObservation,
	parserSelfTest: { ok: boolean; failures: string[] },
	additionalFailures: readonly string[] = [],
): PreflightResult {
	const baselineResult = inspectSide(baseline, normalized);
	const candidateResult = inspectSide(candidate, normalized);
	const failures = [
		...baselineResult.failures.map(item => `baseline：${item}`),
		...candidateResult.failures.map(item => `candidate：${item}`),
		...parserSelfTest.failures.map(item => `会话解析器：${item}`),
		...additionalFailures,
	];
	let comparison: PreflightResult["comparison"];
	if (normalized.variable) {
		const basePrompt = canonicalPrompt(baseline.prompt, normalized.variable.text, sidePaths(baseline));
		const candidatePrompt = canonicalPrompt(candidate.prompt, normalized.variable.text, sidePaths(candidate));
		const canonicalPromptsEqual = basePrompt === candidatePrompt;
		const baseToolsText = canonicalPrompt(baseline.toolsText, normalized.variable.text, sidePaths(baseline));
		const candidateToolsText = canonicalPrompt(candidate.toolsText, normalized.variable.text, sidePaths(candidate));
		const toolDefinitionsEqual = baseToolsText === candidateToolsText;
		const baseTools = [...new Set(baseline.tools)].sort();
		const candidateTools = [...new Set(candidate.tools)].sort();
		const toolSetsEqual =
			baseTools.length === candidateTools.length && baseTools.every((name, index) => name === candidateTools[index]);
		if (!canonicalPromptsEqual) {
			failures.push(`移除声明变量后两侧渲染提示词仍不同：${firstDifference(basePrompt, candidatePrompt)}`);
		}
		if (!toolDefinitionsEqual) {
			failures.push(`移除声明变量后两侧工具定义仍不同：${firstDifference(baseToolsText, candidateToolsText)}`);
		}
		if (!toolSetsEqual) {
			failures.push(`两侧工具集合不同：baseline=${baseTools.join(",")} candidate=${candidateTools.join(",")}`);
		}
		comparison = {
			canonicalPromptsEqual,
			toolDefinitionsEqual,
			toolSetsEqual,
			changedProjectFiles: normalized.variable.changedProjectFiles,
			changedSourcePaths: normalized.variable.changedSourcePaths,
		};
	}
	return {
		ok: failures.length === 0,
		failures,
		baseline: baselineResult,
		candidate: candidateResult,
		...(comparison ? { comparison } : {}),
		parserSelfTest,
	};
}
