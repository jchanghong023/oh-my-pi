import * as fs from "node:fs/promises";
import * as path from "node:path";
import { freeModel } from "../e2e/helpers/model";
import type { ScoreInput } from "./jch-context-score";

export interface VariantExpectation {
	/** Expected occurrences of `variable.text` in the selected tool or system prompt. */
	count?: number;
	/** Whether the selected tool body or system prompt starts with `variable.text` after leading whitespace. */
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

interface RelatedToolText {
	tool: string;
	baseline: string;
	candidate: string;
}

interface VersionToolTarget {
	tool: string;
	text: string;
	baseline: Required<Pick<VariantExpectation, "count" | "atStart">>;
	candidate: Required<Pick<VariantExpectation, "count" | "atStart">>;
}

export interface ContextRunInput {
	task: string;
	model?: string;
	files?: Record<string, string>;
	pi?: boolean;
	mode?: "version" | "variant" | "mode";
	score?: ScoreInput;
	/** Read-only per-side checks for installed-vs-source PI tool text. */
	target?: VersionToolTarget;
	variable?: {
		name: string;
		text: string;
		tool?: string;
		related?: RelatedToolText[];
		baseline: VariantSideInput;
		candidate: VariantSideInput;
	};
}

export interface NormalizedSide {
	label: "baseline" | "candidate";
	pi: boolean;
	files: Record<string, string>;
	source: Array<{ path: string; absolute: string; content: string }>;
	expect?: VariantExpectation;
}

export interface NormalizedContextRun {
	task: string;
	model: string;
	mode: NonNullable<ContextRunInput["mode"]>;
	baseline: NormalizedSide;
	candidate: NormalizedSide;
	target?: Pick<VersionToolTarget, "tool" | "text">;
	variable?: {
		name: string;
		text: string;
		tool?: string;
		related?: RelatedToolText[];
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
	model?: string;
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
const piTools = ["bash", "edit", "eval", "grep", "read", "task", "todo", "wait", "write"];
const ordinaryBasePrompt = "You are omp's trusted coding assistant.";
const piBasePrompt = "You are a coding assistant in OMP.";
const projectRuleFiles = ["AGENTS.md", ".omp/RULES.md"];
const separatorLimits = [2, 1, 0] as const;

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

function validateExpectation(label: string, expect: VariantExpectation | undefined, tool: string | undefined): void {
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
	if (expect.inFile !== undefined) {
		if (tool) throw new Error(`${label} 的工具内目标指令不能使用 expect.inFile`);
		relativeName(expect.inFile, `${label} 的 expect.inFile`);
	}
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

function validateToolName(tool: unknown, field: string): void {
	if (typeof tool !== "string" || !tool || /\s/.test(tool)) throw new Error(`${field} 必须是单个工具名称`);
}

function validateRelated(related: RelatedToolText[] | undefined): RelatedToolText[] | undefined {
	if (related === undefined) return undefined;
	if (!Array.isArray(related)) throw new Error("variable.related 必须是关联工具文本数组");
	return related.map((item, index) => {
		const field = `variable.related[${index}]`;
		if (!item || typeof item !== "object") throw new Error(`${field} 必须是关联工具文本`);
		validateToolName(item.tool, `${field}.tool`);
		for (const label of ["baseline", "candidate"] as const) {
			if (typeof item[label] !== "string" || !item[label].trim()) {
				throw new Error(`${field}.${label} 必须是非空工具文本原文`);
			}
		}
		if (normalizeText(item.baseline) === normalizeText(item.candidate)) {
			throw new Error(`${field} 的两侧关联文本必须不同`);
		}
		return { tool: item.tool, baseline: item.baseline, candidate: item.candidate };
	});
}

function validateVersionTarget(target: VersionToolTarget): void {
	if (
		!target ||
		typeof target !== "object" ||
		Object.keys(target).some(key => !["tool", "text", "baseline", "candidate"].includes(key))
	) {
		throw new Error("target 只接受 tool、text、baseline 和 candidate，不接受覆盖");
	}
	validateToolName(target.tool, "target.tool");
	if (!piTools.includes(target.tool)) throw new Error(`target.tool 不是 PI 工具：${target.tool}`);
	if (typeof target.text !== "string" || !target.text.trim()) throw new Error("target.text 必须是非空目标指令原文");
	for (const label of ["baseline", "candidate"] as const) {
		const expect = target[label];
		if (
			!expect ||
			typeof expect !== "object" ||
			Object.keys(expect).some(key => key !== "count" && key !== "atStart") ||
			expect.count === undefined ||
			expect.atStart === undefined
		) {
			throw new Error(`target.${label} 必须且只声明 count 和 atStart，不接受覆盖`);
		}
		validateExpectation(`target.${label}`, expect, target.tool);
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
	if (mode !== "version" && mode !== "variant" && mode !== "mode") throw new Error(`未知实测模式：${String(mode)}`);
	if (input.pi !== undefined && typeof input.pi !== "boolean") throw new Error("pi 必须是布尔值");
	const pi = input.pi ?? false;
	const commonFiles = normalizeProjectFiles(input.files, "初始文件");
	const target = input.target;
	if (target !== undefined) {
		if (mode !== "version" || !pi) throw new Error("target 仅用于两侧均为 PI 的版本对照");
		validateVersionTarget(target);
	}
	if (mode !== "variant") {
		if (input.variable !== undefined) {
			throw new Error(`${mode === "version" ? "版本" : "模式"}对照不接受 variable，请使用 mode: "variant"`);
		}
		if (mode === "version" && ("source" in input || "baseline" in input || "candidate" in input)) {
			throw new Error("版本对照不接受源码或单侧项目覆盖");
		}
		if (mode === "mode" && pi) throw new Error('mode: "mode" 固定为普通模式对 PI，不能两侧同时指定 pi: true');
		return {
			task: input.task,
			model,
			mode,
			baseline: { label: "baseline", pi, files: { ...commonFiles }, source: [], expect: target?.baseline },
			candidate: {
				label: "candidate",
				pi: mode === "mode" || pi,
				files: { ...commonFiles },
				source: [],
				expect: target?.candidate,
			},
			...(target ? { target: { tool: target.tool, text: target.text } } : {}),
		};
	}
	const variable = input.variable;
	if (!variable || typeof variable !== "object") throw new Error("同版本对照必须提供 variable");
	if (typeof variable.name !== "string" || !variable.name.trim()) throw new Error("variable.name 不能为空");
	if (typeof variable.text !== "string" || !variable.text.trim()) {
		throw new Error("variable.text 必须是非空目标指令原文");
	}
	if (variable.tool !== undefined) validateToolName(variable.tool, "variable.tool");
	const related = validateRelated(variable.related);
	if (!variable.baseline || !variable.candidate) throw new Error("variable 必须包含 baseline 和 candidate 两套覆盖");
	validateExpectation("baseline", variable.baseline.expect, variable.tool);
	validateExpectation("candidate", variable.candidate.expect, variable.tool);
	const baseFiles = { ...commonFiles, ...normalizeProjectFiles(variable.baseline.files, "baseline 项目覆盖") };
	const candidateFiles = {
		...commonFiles,
		...normalizeProjectFiles(variable.candidate.files, "candidate 项目覆盖"),
	};
	const fileNames = new Set([...Object.keys(baseFiles), ...Object.keys(candidateFiles)]);
	const changedProjectFiles = [...fileNames].filter(name => baseFiles[name] !== candidateFiles[name]).sort();
	for (const name of changedProjectFiles) {
		if (!projectRuleFiles.includes(name)) throw new Error(`两侧初始业务文件必须一致：${name}`);
		if (variable.tool) throw new Error(`工具内变量不允许两侧项目规则不同：${name}`);
		const base = baseFiles[name] ?? "";
		const candidate = candidateFiles[name] ?? "";
		const needle = normalizeText(variable.text);
		const canonicalCandidate = canonicalProjectFile(candidate, needle);
		if (
			base === candidate ||
			!canonicalProjectFile(base, needle).some(content => canonicalCandidate.includes(content))
		) {
			throw new Error(`两侧项目规则只允许目标指令不同：${name}`);
		}
	}
	const baseSource = await normalizeSource(root, "baseline", variable.baseline.source);
	const candidateSource = await normalizeSource(root, "candidate", variable.candidate.source);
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
		baseline: { label: "baseline", pi, files: baseFiles, source: baseSource, expect: variable.baseline.expect },
		candidate: {
			label: "candidate",
			pi,
			files: candidateFiles,
			source: candidateSource,
			expect: variable.candidate.expect,
		},
		variable: {
			name: variable.name,
			text: variable.text,
			...(variable.tool ? { tool: variable.tool } : {}),
			...(related ? { related } : {}),
			changedProjectFiles,
			changedSourcePaths,
		},
	};
}

function occurrences(text: string, needle: string): number[] {
	const positions: number[] = [];
	for (let from = 0; from < text.length;) {
		const index = text.indexOf(needle, from);
		if (index < 0) break;
		positions.push(index);
		from = index + 1;
	}
	return positions;
}

interface ToolBlock {
	name: string;
	start: number;
	body: string;
}

function parseToolBlocks(toolsText: string): ToolBlock[] {
	const headings = [...toolsText.matchAll(/^# Tool: (\S+)[ \t]*$/gm)];
	return headings.map((heading, index) => {
		const start = heading.index + heading[0].length + 1;
		const next = headings[index + 1]?.index ?? toolsText.length;
		const end = headings[index + 1] && toolsText.slice(next - 2, next) === "\n\n" ? next - 2 : next;
		return { name: heading[1]!, start, body: toolsText.slice(start, end) };
	});
}

function singleTool(
	blocks: readonly ToolBlock[],
	names: readonly string[],
	tool: string,
	failures: string[],
): ToolBlock | undefined {
	const matches = blocks.filter(block => block.name === tool);
	if (!names.includes(tool) || matches.length !== 1) {
		failures.push(`工具 ${tool} 未启用或没有唯一的渲染定义（命中 ${matches.length} 个）`);
		return undefined;
	}
	return matches[0];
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

function inspectSide(
	observation: PreflightSideObservation,
	normalized: NormalizedContextRun,
	toolBlocks: readonly ToolBlock[],
): PreflightSideResult {
	const side = observation.label === "baseline" ? normalized.baseline : normalized.candidate;
	const prompt = normalizeText(observation.prompt);
	const target = normalized.variable ?? normalized.target;
	const text = target ? normalizeText(target.text) : "";
	const expect = side.expect;
	const failures: string[] = [];
	const tools = [...new Set(observation.tools.filter(Boolean))];
	const targetTool = target?.tool ? singleTool(toolBlocks, tools, target.tool, failures) : undefined;
	const body = target?.tool ? (targetTool?.body ?? "") : prompt;
	const instructionCount = target ? occurrences(body, text).length : null;
	const instructionAtStart = target ? body.trimStart().startsWith(text) : null;
	if (
		target?.tool &&
		(prompt.includes(text) || toolBlocks.some(block => block !== targetTool && block.body.includes(text)))
	) {
		failures.push(`目标指令出现在指定工具 ${target.tool} 之外`);
	}
	const instructionInFile = target
		? !!expect?.inFile && renderedFileContains(prompt, observation.projectRoot, expect.inFile, text)
		: null;
	const projectRules = Object.entries(side.files)
		.filter(([name]) => projectRuleFiles.includes(name))
		.map(([name, content]) => {
			const body = normalizeText(content).trim();
			const loaded =
				!body ||
				(name === "AGENTS.md"
					? renderedFileContains(prompt, observation.projectRoot, name, body)
					: prompt.includes(body));
			return { path: name, loaded };
		});
	for (const rule of projectRules) {
		if (!rule.loaded) failures.push(`项目规则未加载：${rule.path}`);
	}
	const workstation = /^<workstation>\n([\s\S]*?)^<\/workstation>$/m.exec(prompt)?.[1];
	const model = workstation && /^- Model: ([^\s]+)[ \t]*$/m.exec(workstation)?.[1];
	if (!model || !modelPattern.test(model)) {
		failures.push("渲染提示缺少模型标识");
	} else if (model.split("/", 1)[0] !== normalized.model.split("/", 1)[0]) {
		failures.push(`渲染模型提供方与请求不符：${model}，预期 ${normalized.model}`);
	}
	const skills = /^<skills>\n([\s\S]*?)^<\/skills>$/m.exec(prompt)?.[1];
	const skillsLoaded = /^<skills>[ \t]*$/m.test(prompt);
	if (side.pi) {
		if (skillsLoaded) failures.push("PI 不应加载自动技能目录");
		const missing = piTools.filter(name => !tools.includes(name));
		const extra = tools.filter(name => !piTools.includes(name));
		if (missing.length || extra.length) {
			failures.push(`PI 九工具不符：缺少 ${missing.join(",") || "无"}；额外 ${extra.join(",") || "无"}`);
		}
	} else {
		if (!skills || !/^- jch-fushu:/m.test(skills)) failures.push("技能目录未加载：缺少 jch-fushu");
		if (tools.length === 0) failures.push("工具列表为空，未读取活动工具定义");
	}
	if (normalized.mode === "mode") {
		const expectedBase = side.pi ? piBasePrompt : ordinaryBasePrompt;
		const base = prompt.trimStart().replace(/^<critical>\n[\s\S]*?\n<\/critical>\s*/, "");
		if (base.split("\n", 1)[0] !== expectedBase) {
			failures.push(`${side.pi ? "PI" : "普通模式"}的基础提示不符`);
		}
	}
	if (expect) {
		if (expect.count !== undefined && instructionCount !== expect.count) {
			failures.push(`目标指令出现 ${instructionCount} 次，预期 ${expect.count} 次`);
		}
		if (expect.atStart !== undefined && instructionAtStart !== expect.atStart) {
			const location = target?.tool ? `工具 ${target.tool} 的` : "提示词";
			failures.push(
				`目标指令${instructionAtStart ? "位于" : "不在"}${location}开头，预期${expect.atStart ? "位于" : "不在"}开头`,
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
		...(model ? { model } : {}),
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

function normalizeSidePaths(text: string, paths: readonly string[]): string {
	const variants = paths
		.flatMap((item, index) => {
			const normalized = normalizeText(path.resolve(item));
			return [normalized, normalized.replaceAll("\\", "/"), normalized.replaceAll("/", "\\")].map(value => ({
				value,
				replacement: `<SIDE_PATH_${index}>`,
			}));
		})
		.sort((left, right) => right.value.length - left.value.length);
	for (const variant of variants) text = text.replaceAll(variant.value, variant.replacement);
	return text;
}

interface Removal {
	start: number;
	end: number;
}

function removeSpans(text: string, removals: Removal[], failures: string[]): string {
	let end = text.length;
	for (const removal of removals.sort((left, right) => right.start - left.start)) {
		if (removal.end > end) {
			failures.push("声明删除的目标或关联文本重叠");
			continue;
		}
		text = text.slice(0, removal.start) + text.slice(removal.end);
		end = removal.start;
	}
	return text;
}

function instructionSpans(text: string, needle: string, separatorLimit = 2): Removal[] {
	return occurrences(text, needle).map(start => {
		const end = start + needle.length;
		if (!separatorLimit) return { start, end };

		// A standalone instruction can introduce its own line or paragraph separator.
		const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
		if (text.slice(lineStart, start).trim()) return { start, end };
		const rest = text.slice(end);
		const separator = (separatorLimit === 1 ? /^[ \t]*\n/ : /^[ \t]*\n(?:[ \t]*\n)?/).exec(rest)?.[0] ?? "";
		const spanEnd = end + separator.length;
		if (spanEnd !== text.length) return separator ? { start: lineStart, end: spanEnd } : { start, end };
		let spanStart = lineStart;
		for (let i = separator.split("\n").length - 1; i < separatorLimit && text[spanStart - 1] === "\n"; i++)
			spanStart--;
		return { start: spanStart, end: spanEnd };
	});
}

function canonicalProjectFile(text: string, needle: string): string[] {
	const normalized = normalizeText(text);
	// Match the target across line-ending conventions without hiding byte changes elsewhere in the file.
	const crlf = [...text.matchAll(/\r\n/g)].map((match, skipped) => match.index - skipped);
	const originalIndex = (index: number) => index + crlf.filter(offset => offset < index).length;
	return separatorLimits.flatMap(limit => {
		const failures: string[] = [];
		const removals = instructionSpans(normalized, needle, limit).map(({ start, end }) => ({
			start: originalIndex(start),
			end: originalIndex(end),
		}));
		const content = removeSpans(text, removals, failures);
		return failures.length ? [] : [content];
	});
}

function canonicalTools(
	observation: PreflightSideObservation,
	toolsText: string,
	blocks: readonly ToolBlock[],
	variable: NonNullable<NormalizedContextRun["variable"]>,
	failures: string[],
): string[] {
	const removals: Removal[] = [];
	for (const related of variable.related ?? []) {
		const block = singleTool(blocks, observation.tools, related.tool, failures);
		if (!block) continue;
		const text = normalizeText(related[observation.label]);
		const matches = occurrences(block.body, text);
		if (matches.length !== 1) {
			failures.push(
				`工具 ${related.tool} 的关联文本须精确出现一次，实际出现 ${matches.length} 次：${related[observation.label]}`,
			);
			continue;
		}
		const start = block.start + matches[0]!;
		removals.push({ start, end: start + text.length });
	}
	// inspectSide has already reported if the target tool was not uniquely rendered.
	const block = blocks.find(item => item.name === variable.tool);
	if (!block) return [removeSpans(toolsText, removals, failures)];
	const needle = normalizeText(variable.text);
	// The render format adds its own blank line before the schema. An appended instruction can
	// reuse the description's existing newline, so keep exact and shorter separator removals too.
	return separatorLimits.flatMap(limit => {
		const target = instructionSpans(block.body, needle, limit).map(({ start, end }) => ({
			start: block.start + start,
			end: block.start + end,
		}));
		const overlaps: string[] = [];
		const canonical = removeSpans(toolsText, [...removals, ...target], overlaps);
		if (!overlaps.length) return [canonical];
		if (limit === 0) failures.push(...overlaps);
		return [];
	});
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
	const baseToolsText = normalizeText(baseline.toolsText);
	const candidateToolsText = normalizeText(candidate.toolsText);
	const baseBlocks = parseToolBlocks(baseToolsText);
	const candidateBlocks = parseToolBlocks(candidateToolsText);
	const baselineResult = inspectSide(baseline, normalized, baseBlocks);
	const candidateResult = inspectSide(candidate, normalized, candidateBlocks);
	const failures = [
		...baselineResult.failures.map(item => `baseline：${item}`),
		...candidateResult.failures.map(item => `candidate：${item}`),
		...parserSelfTest.failures.map(item => `会话解析器：${item}`),
		...additionalFailures,
	];
	if (!parserSelfTest.ok && parserSelfTest.failures.length === 0) failures.push("会话解析器自检未通过");
	if (baselineResult.model && candidateResult.model && baselineResult.model !== candidateResult.model) {
		failures.push(`两侧渲染模型不同：baseline=${baselineResult.model} candidate=${candidateResult.model}`);
	}
	let comparison: PreflightResult["comparison"];
	const variable = normalized.variable;
	if (variable) {
		const canonical = (
			observation: PreflightSideObservation,
			toolsText: string,
			blocks: readonly ToolBlock[],
			result: PreflightSideResult,
		) => {
			const before = result.failures.length;
			const paths = sidePaths(observation);
			const rawPrompt = normalizeText(observation.prompt);
			const prompt = variable.tool
				? rawPrompt
				: removeSpans(rawPrompt, instructionSpans(rawPrompt, normalizeText(variable.text)), result.failures);
			const tools = canonicalTools(observation, toolsText, blocks, variable, result.failures);
			failures.push(...result.failures.slice(before).map(item => `${result.label}：${item}`));
			return {
				prompt: normalizeSidePaths(prompt, paths),
				tools: tools.map(text => normalizeSidePaths(text, paths)),
			};
		};
		const base = canonical(baseline, baseToolsText, baseBlocks, baselineResult);
		const next = canonical(candidate, candidateToolsText, candidateBlocks, candidateResult);
		const canonicalPromptsEqual = base.prompt === next.prompt;
		const toolDefinitionsEqual = base.tools.some(text => next.tools.includes(text));
		const baseTools = [...new Set(baseline.tools)].sort();
		const candidateTools = [...new Set(candidate.tools)].sort();
		const toolSetsEqual =
			baseTools.length === candidateTools.length && baseTools.every((name, index) => name === candidateTools[index]);
		if (!canonicalPromptsEqual) {
			failures.push(`移除声明变量后两侧渲染提示词仍不同：${firstDifference(base.prompt, next.prompt)}`);
		}
		if (!toolDefinitionsEqual) {
			failures.push(
				`移除声明变量后两侧工具定义仍不同：${firstDifference(base.tools[0] ?? "", next.tools[0] ?? "")}`,
			);
		}
		if (!toolSetsEqual) {
			failures.push(`两侧工具集合不同：baseline=${baseTools.join(",")} candidate=${candidateTools.join(",")}`);
		}
		comparison = {
			canonicalPromptsEqual,
			toolDefinitionsEqual,
			toolSetsEqual,
			changedProjectFiles: variable.changedProjectFiles,
			changedSourcePaths: variable.changedSourcePaths,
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
