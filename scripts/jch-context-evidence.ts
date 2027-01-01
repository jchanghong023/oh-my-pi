import * as fs from "node:fs/promises";
import * as path from "node:path";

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

export interface ContextSessionEvidence {
	sessionId: string | null;
	headerLine: number | null;
	model: {
		requested: string;
		actual: string[];
		fallback: boolean | null;
		routes: Array<{ model: string; fallback: boolean }>;
	};
	input: { taskMatched: boolean | null };
	toolCalls: Array<{ name: string; error: boolean | null }>;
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
	const toolCalls: Array<{ name: string; error: boolean | null }> = [];
	const callByKey = new Map<string, number>();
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
		if (entry.type !== "message") continue;
		const message = record(entry.message);
		const role = message.role;
		if (role === "user") {
			if (firstUserMatched === null) {
				firstUserMatched = text(message.content).includes(options.task);
			}
			continue;
		}
		if (role === "toolResult") {
			const name = typeof message.toolName === "string" ? message.toolName : "";
			if (!name) continue;
			const key = typeof message.toolCallId === "string" ? message.toolCallId : name;
			let index = callByKey.get(key);
			if (index === undefined) index = toolCalls.findIndex(call => call.name === name && call.error === null);
			if (index >= 0) toolCalls[index]!.error = message.isError === true;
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
				const index = toolCalls.push({ name, error: null }) - 1;
				if (typeof item.id === "string" && item.id) callByKey.set(item.id, index);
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

async function projectFileNames(root: string, relative = ""): Promise<string[]> {
	const names: string[] = [];
	const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
	for (const entry of entries) {
		const child = path.posix.join(relative.replaceAll("\\", "/"), entry.name);
		if (entry.isDirectory()) names.push(...(await projectFileNames(root, child)));
		else if (entry.isFile()) names.push(child);
	}
	return names;
}

/** Compare the final project tree with the files written before the session launched. */
export async function compareProjectFiles(root: string, initial: Record<string, string>): Promise<FileChange[]> {
	const current = new Set(await projectFileNames(root));
	const initialNames = Object.keys(initial).map(name => name.replaceAll("\\", "/"));
	const names = [...new Set([...current, ...initialNames])].sort();
	const changes: FileChange[] = [];
	for (const name of names) {
		const inInitial = Object.hasOwn(initial, name);
		const inCurrent = current.has(name);
		if (!inInitial) {
			changes.push({ path: name, status: "added", bytes: (await Bun.file(path.join(root, name)).bytes()).length });
			continue;
		}
		if (!inCurrent) {
			changes.push({ path: name, status: "deleted", bytes: null });
			continue;
		}
		const bytes = await Bun.file(path.join(root, name)).bytes();
		const expected = Buffer.from(initial[name]!, "utf8");
		if (bytes.length !== expected.length || Buffer.compare(Buffer.from(bytes), expected) !== 0) {
			changes.push({ path: name, status: "modified", bytes: bytes.length });
		}
	}
	return changes;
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
