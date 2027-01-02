import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { titleTextFromSkillPrompt } from "../packages/coding-agent/src/session/transcript/skill-title-input";
import { patchInputPaths } from "../packages/utils/src/edit-input-paths";

type JsonRecord = Record<string, unknown>;

export interface JournalRecord {
	line: number;
	data: JsonRecord;
}

export interface ParsedContextJournal {
	records: JournalRecord[];
	entries: JsonRecord[];
	gaps: string[];
}

export interface FileChange {
	path: string;
	status: "added" | "modified" | "deleted";
	/** Null for a deletion or when a former regular file was replaced by another entry type. */
	bytes: number | null;
}

export interface PromptDeliveryEvidence {
	snapshotLine: number | null;
	deliveryLine: number | null;
	promptSource: "delivery" | "snapshot" | null;
	toolsSource: "delivery" | "snapshot" | null;
	snapshotBlocks: number | null;
	deliveredBlocks: number | null;
	addedPromptBlocks: string[];
	removedPromptBlocks: string[];
	projectRuleRangesComplete: boolean | null;
	gaps: string[];
}

export interface ContextUsageEvidence {
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	reasoningTokens: number | null;
	totalTokens: number | null;
	assistantTurns: number;
	usageRecords: number;
	missingFields: string[];
}

interface FileEffect {
	path: string;
	before?: string | null;
	after?: string | null;
}

export interface ContextToolCall {
	name: string;
	error: boolean | null;
	turn?: number;
	paths?: string[];
	effects?: FileEffect[];
	noop?: true;
	operation?: string;
	retry?: true;
}

export function contentDigest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export interface ContextSessionEvidence {
	/** First observed model request body, in bytes before transport compression. */
	requestBytes: number | null;
	sessionId: string | null;
	headerLine: number | null;
	model: {
		requested: string;
		actual: string[];
		fallback: boolean | null;
		routes: Array<{ model: string; fallback: boolean }>;
	};
	input: { taskMatched: boolean | null };
	toolCalls: ContextToolCall[];
	errors: Array<{ kind: string; message: string }>;
	retries: Array<{ kind: string; detail: string }>;
	usage: ContextUsageEvidence;
	elapsedMs: number;
	exitCode: number | null;
	finalAnswer: string | null;
	fileChanges: FileChange[];
	promptEvidence: PromptDeliveryEvidence;
	gaps: string[];
}

export interface AnalyzeOptions {
	requestBytes?: number;
	task: string;
	requestedModel: string;
	expectedSessionId: string;
	elapsedMs: number;
	exitCode: number | null;
	fileChanges: FileChange[];
}

function record(value: unknown): JsonRecord {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value
		.map(item => {
			const block = record(item);
			if (block.type === "text" && typeof block.text === "string") return block.text;
			return typeof block.text === "string" ? block.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

/** Parse complete JSONL lines, keeping readable records when a trailing fragment is invalid. */
export function parseContextJournalText(content: string): ParsedContextJournal {
	const records: JournalRecord[] = [];
	const gaps: string[] = [];
	const lines = content.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			const data = record(parsed);
			if (Object.keys(data).length === 0) {
				gaps.push(`第 ${index + 1} 行不是对象`);
				continue;
			}
			records.push({ line: index + 1, data });
		} catch {
			gaps.push(`第 ${index + 1} 行无法解析`);
		}
	}
	return { records, entries: records.map(item => item.data), gaps };
}

export async function readContextJournal(file: string | null): Promise<ParsedContextJournal> {
	if (!file) return { records: [], entries: [], gaps: ["未找到会话文件"] };
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(file).bytes();
	} catch {
		return { records: [], entries: [], gaps: ["会话文件不可读取"] };
	}
	const end = bytes.lastIndexOf(10) + 1;
	const gaps: string[] = [];
	if (end < bytes.length) gaps.push("会话文件末条记录未写完");
	const parsed = parseContextJournalText(new TextDecoder().decode(bytes.subarray(0, end)));
	return { records: parsed.records, entries: parsed.entries, gaps: [...gaps, ...parsed.gaps] };
}

function multisetMinus(left: readonly string[], right: readonly string[]): string[] {
	const result = [...left];
	for (const item of right) {
		const index = result.indexOf(item);
		if (index >= 0) result.splice(index, 1);
	}
	return result;
}

function isFirstUserEntry(entry: JsonRecord): boolean {
	if (entry.type === "message") return record(entry.message).role === "user";
	return entry.type === "custom_message" && entry.attribution === "user";
}

function matchesUserInput(entry: JsonRecord, task: string): boolean {
	if (entry.type === "message") return text(record(entry.message).content).includes(task);
	if (entry.customType !== "skill-prompt") return text(entry.content).includes(task);
	const details = record(entry.details);
	// The expanded skill body is not what the user asked, even when it contains the task text.
	return (
		titleTextFromSkillPrompt({ ...entry, role: "custom" })?.includes(task) === true ||
		(typeof details.prompt === "string" && details.prompt.includes(task)) ||
		(typeof details.args === "string" && details.args.includes(task))
	);
}

function toolPath(value: unknown, cwd: unknown): string | undefined {
	if (typeof value !== "string" || !value || /^(?:\w+:\/\/|[~@](?:\/|\\))/.test(value)) return undefined;
	const raw = value.replaceAll("\\", "/");
	const absolute = raw.startsWith("/") || /^[a-z]:/i.test(raw);
	const root = typeof cwd === "string" ? cwd.replaceAll("\\", "/") : "";
	const impl = /^[a-z]:/i.test(raw) || /^[a-z]:/i.test(root) || root.startsWith("//") ? path.win32 : path.posix;
	if (absolute && !impl.isAbsolute(root)) return undefined;
	const name = (absolute ? impl.relative(root, raw) : impl.normalize(raw)).replaceAll("\\", "/");
	return name && name !== "." && name !== ".." && !name.startsWith("../") && !impl.isAbsolute(name) ? name : undefined;
}

function callPaths(name: string, args: unknown, cwd: unknown): string[] {
	const { path: target, input, edits } = record(args);
	const script = typeof input === "string" ? input : typeof args === "string" ? args : "";
	const candidates =
		name === "edit" || name === "apply_patch"
			? [target, ...patchInputPaths(script), ...list(edits).map(edit => record(edit).rename)]
			: [target];
	return [...new Set(candidates.map(value => toolPath(value, cwd)).filter(value => value !== undefined))];
}

function operationDigest(toolName: string, args: unknown): string | undefined {
	if (args === undefined || args === null || (typeof args === "object" && !Object.keys(args).length)) return undefined;
	const tool = toolName === "apply_patch" ? "edit" : toolName;
	return contentDigest(
		`${tool}:${JSON.stringify(args, (_key, value: unknown) => {
			const object = record(value);
			return value && typeof value === "object" && !Array.isArray(value)
				? Object.fromEntries(
						Object.keys(object)
							.sort()
							.map(key => [key, object[key]]),
					)
				: value;
		})}`,
	);
}

function editEffects(message: JsonRecord, cwd: unknown): FileEffect[] {
	if (message.noop === true) return [];
	const details = record(message.details);
	const files = Array.isArray(details.perFileResults) ? details.perFileResults.map(record) : [details];
	return files.flatMap(file => {
		const target = toolPath(file.path, cwd);
		if (!target || file.isError === true || file.rejected || file.snapshotsPruned === true) return [];
		const source = toolPath(file.sourcePath, cwd);
		const destination = toolPath(file.move, cwd) ?? target;
		const moved = (source ?? target) !== destination;
		const before =
			typeof file.oldText === "string" ? contentDigest(file.oldText) : file.op === "create" ? null : undefined;
		const after =
			typeof file.newText === "string" ? contentDigest(file.newText) : file.op === "delete" ? null : undefined;
		if (moved)
			return [
				{ path: source ?? target, before, after: null },
				{ path: destination, before: null, after },
			];
		return [{ path: target, before, after }];
	});
}

function promptEvidenceOf(records: readonly JournalRecord[]): PromptDeliveryEvidence {
	const boundary = records.findIndex(recordEntry => isFirstUserEntry(recordEntry.data));
	const beforeBoundary = boundary >= 0 ? records.slice(0, boundary) : records;
	const head = beforeBoundary.find(
		recordEntry => recordEntry.data.type === "custom" && recordEntry.data.customType === "committed-head",
	);
	const delivery = beforeBoundary.find(
		recordEntry => recordEntry.data.type === "custom" && recordEntry.data.customType === "first-turn-delivery",
	);
	const headData = record(head?.data.data);
	const deliveryData = record(delivery?.data.data);
	const headPrompt = Array.isArray(headData.systemPrompt)
		? headData.systemPrompt.filter((block): block is string => typeof block === "string")
		: null;
	const deliveredPrompt = Array.isArray(deliveryData.systemPrompt)
		? deliveryData.systemPrompt.filter((block): block is string => typeof block === "string")
		: null;
	const gaps: string[] = [];
	if (!delivery) gaps.push("缺少发送前上下文记录，仅审查首轮快照，无法确认发送前追加或调整");
	if (delivery) {
		if (!Array.isArray(deliveryData.projectRuleRanges)) {
			gaps.push("发送前记录缺少项目规则位置，按可核实的来源排除；其余项目规则来源未确认");
		} else if (deliveryData.projectRuleRangesComplete === false) {
			gaps.push("发送前记录无法完整映射项目规则位置，部分项目规则可能未扣除");
		}
	}
	const headHasTools = Boolean(
		record(head?.data.data).wire && record(record(head?.data.data).wire).tools !== undefined,
	);
	const deliveryHasTools = delivery ? Object.hasOwn(deliveryData, "tools") : false;
	const promptSource = deliveredPrompt ? "delivery" : headPrompt ? "snapshot" : null;
	const toolsSource = deliveryHasTools ? "delivery" : headHasTools ? "snapshot" : null;
	return {
		snapshotLine: head?.line ?? null,
		deliveryLine: delivery?.line ?? null,
		promptSource,
		toolsSource,
		snapshotBlocks: headPrompt?.length ?? null,
		deliveredBlocks: deliveredPrompt?.length ?? null,
		addedPromptBlocks: headPrompt && deliveredPrompt ? multisetMinus(deliveredPrompt, headPrompt) : [],
		removedPromptBlocks: headPrompt && deliveredPrompt ? multisetMinus(headPrompt, deliveredPrompt) : [],
		projectRuleRangesComplete: delivery
			? typeof deliveryData.projectRuleRangesComplete === "boolean"
				? deliveryData.projectRuleRangesComplete
				: Array.isArray(deliveryData.projectRuleRanges)
					? true
					: null
			: null,
		gaps,
	};
}

/** Derive structured comparison evidence from the original session records. */
export function analyzeContextEvidence(journal: ParsedContextJournal, options: AnalyzeOptions): ContextSessionEvidence {
	const { entries } = journal;
	const gaps = [...journal.gaps];
	const header = journal.records.find(recordEntry => recordEntry.data.type === "session");
	const sessionId = typeof header?.data.id === "string" ? header.data.id : null;
	if (!sessionId) gaps.push("缺少会话头或会话 ID");
	else if (sessionId !== options.expectedSessionId) gaps.push("会话头 ID 与本次启动 ID 不一致");

	const routeEntries = entries.filter(entry => entry.type === "model_change");
	const routes = routeEntries.flatMap(entry => {
		const model = typeof entry.model === "string" ? entry.model : "";
		if (!model) return [];
		return [{ model, fallback: entry.resolvedModelIsFallback === true }];
	});
	const actualModels = new Set<string>();
	const errors: Array<{ kind: string; message: string }> = [];
	const retries: Array<{ kind: string; detail: string }> = [];
	const toolCalls: ContextToolCall[] = [];
	const callByKey = new Map<string, number>();
	const callMetadata: Array<{ turn: number; id?: string }> = [];
	const failedOperations = new Map<string, number>();
	const cwd = header?.data.cwd;
	const usageObjects: Array<{ source: string; usage: JsonRecord }> = [];
	let assistantTurns = 0;
	let lastAssistantText: string | null = null;
	let firstUserMatched: boolean | null = null;

	for (const entry of entries) {
		if (entry.type === "model_usage") {
			const usage = record(entry.usage);
			if (Object.keys(usage).length > 0) usageObjects.push({ source: "model_usage", usage });
			if (typeof entry.errorMessage === "string" && entry.errorMessage) {
				errors.push({ kind: "model_usage", message: entry.errorMessage });
			}
			if (typeof entry.purpose === "string" && entry.purpose.startsWith("stream-retry:")) {
				retries.push({ kind: "stream-retry", detail: entry.purpose.slice("stream-retry:".length) });
			}
			continue;
		}
		if (entry.type === "model_change" && entry.resolvedModelIsFallback === true) {
			const fallback = record(entry.fallback);
			const from = typeof fallback.from === "string" ? fallback.from : "";
			const trigger = typeof fallback.trigger === "string" ? fallback.trigger : "";
			const reason = typeof fallback.reason === "string" ? fallback.reason : "";
			retries.push({
				kind: "model-fallback",
				detail: [from ? `${from} -> ${String(entry.model ?? "")}` : String(entry.model ?? ""), trigger, reason]
					.filter(Boolean)
					.join(": "),
			});
			continue;
		}
		if (isFirstUserEntry(entry)) {
			if (firstUserMatched === null) firstUserMatched = matchesUserInput(entry, options.task);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = record(entry.message);
		const role = message.role;
		if (role === "toolResult") {
			const name = typeof message.toolName === "string" ? message.toolName : "";
			if (!name) continue;
			const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
			let index = id ? callByKey.get(id) : undefined;
			if (index === undefined) {
				const pending = toolCalls.flatMap((call, i) =>
					call.name === name && call.error === null && (!id || !callMetadata[i]?.id) ? [i] : [],
				);
				if (pending.length === 1) index = pending[0];
			}
			const call = index === undefined ? undefined : toolCalls[index];
			const metadata = index === undefined ? undefined : callMetadata[index];
			if (!call || !metadata || call.error !== null) continue;
			call.error = message.isError === true;
			if (call.error) {
				if (call.operation)
					failedOperations.set(call.operation, Math.max(failedOperations.get(call.operation) ?? 0, metadata.turn));
				continue;
			}
			if (message.noop === true) {
				call.noop = true;
			} else if (call.name === "edit" || call.name === "apply_patch") {
				call.effects = editEffects(message, cwd);
			} else if (call.name === "write") {
				const details = record(message.details);
				const target = toolPath(details.resolvedPath, cwd);
				if (target) call.paths = [target];
				const preview = record(details.filePreview);
				if (details.touchesNoFiles === true || details.filePreview === null) call.noop = true;
				else if (target && typeof preview.content === "string" && preview.truncated === false)
					call.effects = [{ path: target, after: contentDigest(preview.content) }];
			}
			continue;
		}
		if (role !== "assistant") continue;
		assistantTurns++;
		if (typeof message.provider === "string" && typeof message.model === "string") {
			actualModels.add(`${message.provider}/${message.model}`);
		}
		const content = list(message.content);
		for (const block of content) {
			const item = record(block);
			if (item.type === "toolCall" || item.type === "tool_call") {
				const name = typeof item.name === "string" ? item.name : "";
				if (!name) continue;
				const args = item.arguments ?? item.args ?? item.input;
				const id = typeof item.id === "string" && item.id ? item.id : undefined;
				const operation = operationDigest(name, args);
				const failureTurn = operation === undefined ? undefined : failedOperations.get(operation);
				const retry = operation !== undefined && failureTurn !== undefined && failureTurn < assistantTurns;
				const paths = callPaths(name, args, cwd);
				const index =
					toolCalls.push({
						name,
						error: null,
						turn: assistantTurns,
						...(paths.length ? { paths } : {}),
						...(operation ? { operation } : {}),
						...(retry ? { retry: true } : {}),
					}) - 1;
				callMetadata.push({ turn: assistantTurns, id });
				if (id) callByKey.set(id, index);
				if (retry) {
					failedOperations.delete(operation);
					retries.push({ kind: "tool-retry", detail: `${name} #${index + 1}` });
				}
			}
		}
		const answer = text(content).trim();
		lastAssistantText = answer || null;
		if (message.stopReason === "error" || typeof message.errorMessage === "string") {
			errors.push({
				kind: "assistant",
				message:
					typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "响应失败",
			});
		}
		const usage = record(message.usage);
		if (Object.keys(usage).length > 0) usageObjects.push({ source: "assistant", usage });
	}

	if (firstUserMatched === null) gaps.push("缺少用户输入记录");
	else if (!firstUserMatched) gaps.push("用户输入与实测任务不一致");
	const fallback = routeEntries.length > 0 ? routes.some(route => route.fallback) : null;
	if (!fallback && fallback !== false) gaps.push("会话未记录模型选择，无法确认是否回退");
	if (actualModels.size === 0) gaps.push("会话未记录实际模型");

	const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoningTokens", "totalTokens"] as const;
	const totals: Record<(typeof fields)[number], number | null> = {
		input: null,
		output: null,
		cacheRead: null,
		cacheWrite: null,
		reasoningTokens: null,
		totalTokens: null,
	};
	const missingFields: string[] = [];
	if (usageObjects.length === 0) {
		gaps.push("会话未记录模型用量");
	} else {
		for (const field of fields) {
			const values = usageObjects
				.map(item => item.usage[field])
				.filter((value): value is number => typeof value === "number");
			if (values.length === 0) {
				missingFields.push(field);
				continue;
			}
			totals[field] = values.reduce((sum, value) => sum + value, 0);
			if (values.length < usageObjects.length) missingFields.push(field);
		}
		if (missingFields.length > 0) gaps.push(`部分模型调用未记录用量字段：${missingFields.join(", ")}`);
	}
	const finalAnswer = lastAssistantText;
	if (finalAnswer === null) gaps.push("缺少最终回答");
	const promptEvidence = promptEvidenceOf(journal.records);
	gaps.push(...promptEvidence.gaps);

	return {
		requestBytes: options.requestBytes ?? null,
		sessionId,
		headerLine: header?.line ?? null,
		model: {
			requested: options.requestedModel,
			actual: [...actualModels],
			fallback,
			routes,
		},
		input: { taskMatched: firstUserMatched },
		toolCalls,
		errors,
		retries,
		usage: {
			...totals,
			assistantTurns,
			usageRecords: usageObjects.length,
			missingFields,
		},
		elapsedMs: options.elapsedMs,
		exitCode: options.exitCode,
		finalAnswer,
		fileChanges: options.fileChanges,
		promptEvidence,
		gaps: [...new Set(gaps)],
	};
}

async function projectFileEntries(root: string, prefix = ""): Promise<Array<{ name: string; file: boolean }>> {
	const names: Array<{ name: string; file: boolean }> = [];
	for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
		const name = path.posix.join(prefix, entry.name);
		names.push({ name, file: entry.isFile() });
		if (entry.isDirectory()) names.push(...(await projectFileEntries(root, name)));
	}
	return names;
}

/** Compare the final project tree with the files written before the session launched. */
export async function compareProjectFiles(root: string, initial: Record<string, string>): Promise<FileChange[]> {
	const keyOf = (name: string) => (process.platform === "win32" ? name.toLowerCase() : name);
	const current = new Map((await projectFileEntries(root)).map(entry => [keyOf(entry.name), entry]));
	const before = new Map(
		Object.entries(initial).map(([file, text]) => {
			const name = file.replaceAll("\\", "/");
			return [keyOf(name), { name, text }];
		}),
	);
	const changes: FileChange[] = [];
	for (const [key, entry] of current) {
		const original = before.get(key);
		if (!entry.file) {
			if (original) changes.push({ path: entry.name, status: "modified", bytes: null });
			continue;
		}
		const bytes = await Bun.file(path.join(root, entry.name)).bytes();
		if (!original || !Buffer.from(original.text).equals(bytes)) {
			changes.push({ path: entry.name, status: original ? "modified" : "added", bytes: bytes.length });
		}
	}
	for (const [key, entry] of before) {
		if (!current.has(key)) changes.push({ path: entry.name, status: "deleted", bytes: null });
	}
	return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Offline self-check used by the launcher before any real model call. */
export function validateJournalParser(): { ok: boolean; failures: string[] } {
	const sample = [
		{ type: "title", title: "not the session header" },
		{ type: "session", id: "parser-self-check", cwd: "C:/work" },
		{ type: "model_change", model: "opencode-go/free", resolvedModelIsFallback: false },
		{
			type: "custom",
			customType: "committed-head",
			data: { systemPrompt: ["Base"], wire: { tools: [{ name: "read" }] }, projectRuleRanges: [] },
		},
		{
			type: "custom",
			customType: "first-turn-delivery",
			data: {
				systemPrompt: ["Role", "Base"],
				tools: [{ name: "read" }],
				projectRuleRanges: [],
				projectRuleRangesComplete: true,
			},
		},
		{ type: "message", message: { role: "user", content: "self-check task" } },
		{
			type: "message",
			message: {
				role: "assistant",
				stopReason: "stop",
				provider: "opencode-go",
				model: "self-check",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, totalTokens: 2 },
				content: [{ type: "text", text: "ok" }],
			},
		},
	];
	const journal = parseContextJournalText(`${sample.map(item => JSON.stringify(item)).join("\n")}\n`);
	const evidence = analyzeContextEvidence(journal, {
		task: "self-check task",
		requestedModel: "opencode-go/free",
		expectedSessionId: "parser-self-check",
		elapsedMs: 0,
		exitCode: 0,
		fileChanges: [],
	});
	const failures: string[] = [];
	if (journal.gaps.length > 0) failures.push(...journal.gaps);
	if (evidence.sessionId !== "parser-self-check") failures.push("会话头识别错误");
	if (evidence.model.fallback !== false) failures.push("模型回退识别错误");
	if (evidence.promptEvidence.promptSource !== "delivery") failures.push("首轮实际发送记录识别错误");
	if (
		evidence.promptEvidence.addedPromptBlocks.length !== 1 ||
		evidence.promptEvidence.addedPromptBlocks[0] !== "Role"
	) {
		failures.push("首轮快照与发送前差异识别错误");
	}
	if (evidence.usage.input !== 1 || evidence.finalAnswer !== "ok") failures.push("用量或最终回答识别错误");
	return { ok: failures.length === 0, failures };
}
