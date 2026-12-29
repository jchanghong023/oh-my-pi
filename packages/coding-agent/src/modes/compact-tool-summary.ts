import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, truncate as truncateToWidth } from "@oh-my-pi/pi-tui/text/width";
import { asRecord, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { splitMagicSections } from "../edit/magic-sections";
import { getEditInputEntries, getPatchInputMode, type InspectedInputEntry } from "../tools/details/edit";
import { fieldQuestions } from "../tools/html-form/data";
import { parseHtmlForm } from "../tools/html-form/parse";
import { isInternalUrlPath, resolveToCwd } from "../tools/path-utils";
import { bashFileChangeDispatches, type ToolCommandDispatch, toolCommandDispatches } from "../tools/tool-commands";
import { readLinkPath } from "../ui/tools/read";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";

export interface CompactFileSummary {
	category: "read" | "write";
	path: string;
	countSuffix: string;
	intent?: string;
	edit?: InspectedInputEntry;
}

export interface CompactToolSummary {
	detail: string;
	command?: string;
	file?: CompactFileSummary;
}

type Fields = Record<string, unknown>;

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function firstText(...values: unknown[]): string | undefined {
	for (const value of values) {
		const result = text(value);
		if (result) return result;
	}
	return undefined;
}

function join(...values: Array<string | undefined>): string {
	return values.filter((value): value is string => !!value).join(" · ");
}

/** Keep a batch representative short enough that its count remains useful. */
function short(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return truncateToWidth(cleanLine(value), TRUNCATE_LENGTHS.LONG);
}

function stringList(value: unknown, kind: string): string | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const first = short(value.find((item): item is string => typeof item === "string" && !!item.trim()));
	if (!first) return undefined;
	return value.length > 1 ? `${first} (${value.length} ${kind})` : first;
}

function taskItem(value: unknown): string | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	return join(short(text(item.agent)), short(text(item.name)), short(text(item.task))) || undefined;
}

function taskTarget(fields: Fields): string | undefined {
	if (!Array.isArray(fields.tasks)) return taskItem(fields);
	const tasks = fields.tasks;
	if (!tasks.length) return undefined;
	let first: string | undefined;
	for (const task of tasks) {
		first = taskItem(task);
		if (first) break;
	}
	return first ? `${first} (${tasks.length} tasks)` : undefined;
}

function astEditTarget(fields: Fields): string {
	if (!Array.isArray(fields.ops)) return "";
	for (const item of fields.ops) {
		const pattern = short(text(asRecord(item)?.pat));
		if (pattern) return `${pattern} (${fields.ops.length} ops)`;
	}
	return "";
}

function questionTarget(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	const form = parseHtmlForm(value);
	const questions = fieldQuestions(form);
	const labels = form.fields
		.filter(field => field.name)
		.map(field => questions.get(field))
		.filter((label): label is string => !!label);
	const label = short(labels[0]);
	return label ? (labels.length > 1 ? `${label} (${labels.length} questions)` : label) : undefined;
}

function location(fields: Fields): string | undefined {
	const file = text(fields.file);
	if (!file) return undefined;
	return typeof fields.line === "number" && Number.isFinite(fields.line) ? `${file}:${fields.line}` : file;
}

function fallback(name: string, fields: Fields): string {
	switch (name) {
		case "ast_grep":
			return join(text(fields.pat), text(fields.path));
		case "ast_edit":
			return astEditTarget(fields);
		case "lsp":
			return join(text(fields.action), location(fields), text(fields.symbol), text(fields.query));
		case "debug":
			return join(
				text(fields.action),
				text(fields.program),
				location(fields),
				text(fields.function),
				text(fields.name),
			);
		case "write":
		case "read":
		case "edit":
		case "apply_patch":
			// Any available target was already handled by fileTargets or freeformEdit.
			return "";
		case "task":
			return taskTarget(fields) ?? "";
		case "todo":
			return join(text(fields.op), text(fields.task), text(fields.phase), stringList(fields.items, "items"));
		case "goal":
			return join(text(fields.op), text(fields.objective));
		case "grep":
		case "glob":
			return join(text(fields.pattern), text(fields.path));
		case "ask":
			return questionTarget(fields.html) ?? "";
		case "manage_skill":
			return join(text(fields.action), text(fields.name));
		case "yield":
			// Workpool yield keys are 1-based item numbers, not result content.
			return typeof fields.key === "number" && Number.isSafeInteger(fields.key) && fields.key > 0
				? String(fields.key)
				: "";
		default:
			return firstText(fields.path, fields.target, fields.url, fields.query, fields.pattern) ?? "";
	}
}

export function cleanLine(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value))).replace(/[\r\n]+/g, " ");
}

/** Request-side file targets of the tools that actually report file operations. */
function fileTargets(name: string, fields: Fields): string[] {
	const single = firstText(fields.path, fields.file_path, fields.target);
	if (name === "ast_edit") {
		const paths = Array.isArray(fields.paths)
			? fields.paths.filter((item): item is string => typeof item === "string" && !!item.trim())
			: [];
		if (paths.length) return paths;
	}
	if (single) return [single];
	return [];
}

/** Resolve a freeform edit once per args snapshot for both compact projections. */
const editTargets = new WeakMap<
	Fields,
	{ name: string; input: string; path?: string; count: number; first?: InspectedInputEntry }
>();

function freeformEdit(name: string, fields: Fields) {
	if (name !== "edit" && name !== "apply_patch") return undefined;
	const input = firstText(fields.input, fields._input);
	if (!input) return undefined;
	const cached = editTargets.get(fields);
	if (cached?.input === input && cached.name === name) return cached;
	const patch = getPatchInputMode(input);
	const sources = new Set<string>();
	let first: InspectedInputEntry | undefined;
	if (name === "edit" && !patch && input.trimStart().startsWith("# ")) {
		for (const run of splitMagicSections(input).runs) sources.add(run.path);
	} else {
		const entries = getEditInputEntries(input, patch ?? "hashline");
		first = entries[0];
		for (const entry of entries) {
			if (entry.path) sources.add(entry.path);
		}
	}
	const result = { name, input, path: sources.values().next().value, count: sources.size, first };
	editTargets.set(fields, result);
	return result;
}

/** Summarize recorded work, never infer outcomes from the command or stdout. */
export function compactBashWork(cwd: string, details: Fields): string | undefined {
	if (
		(!details.toolCommands && !details.changes) ||
		details.timedOut ||
		(details.exitCode !== undefined && details.exitCode !== 0)
	)
		return undefined;
	const result = { details };
	const calls = new Map<string, number>();
	const changed = new Set<string>();
	const read = new Set<string>();
	const addFile = (files: Set<string>, path: unknown) => {
		if (typeof path === "string" && path && !isInternalUrlPath(path)) files.add(resolveToCwd(path, cwd));
	};
	const addChange = (file: unknown) => {
		if (!isRecord(file) || file.isError || file.touchesNoFiles || file.filePreview === null) return;
		if (file.diff === "" && !file.diffOmitted && !file.move && file.op !== "delete" && file.op !== "create") return;
		addFile(changed, file.resolvedPath ?? file.path);
	};
	const collect = ({ tool, mode, exitCode, inner }: ToolCommandDispatch, nested: boolean) => {
		if (mode !== "execute" || exitCode !== 0 || (isRecord(inner) && (inner.isError || inner.cancelled))) return;
		if (nested) calls.set(tool, (calls.get(tool) ?? 0) + 1);
		if (!isRecord(inner)) return;
		if (tool === "read" && !inner.isDirectory && inner.kind !== "url") {
			addFile(read, readLinkPath(inner));
		} else if (tool === "edit" || tool === "write" || tool === "apply_patch") {
			if (Array.isArray(inner.perFileResults)) {
				for (const file of inner.perFileResults) addChange(file);
			} else addChange(inner);
		}
	};
	for (const dispatch of toolCommandDispatches("bash", result)) collect(dispatch, true);
	for (const dispatch of bashFileChangeDispatches(result)) collect(dispatch, false);
	const parts: string[] = [];
	for (const [tool, count] of calls) parts.push(`${tool} ×${count}`);
	if (read.size) parts.push(`读取 ${read.size} 个文件`);
	if (changed.size) {
		const limited = typeof details.changesOmitted === "number" && details.changesOmitted > 0;
		parts.push(`修改${limited ? "至少" : ""} ${changed.size} 个文件`);
	}
	return parts.length ? parts.join(" · ") : undefined;
}

export function compactFileSummary(name: string, args: unknown, intent?: unknown): CompactFileSummary | undefined {
	if (name !== "read" && name !== "write" && name !== "edit" && name !== "apply_patch" && name !== "ast_edit")
		return undefined;
	const fields = asRecord(args) ?? {};
	const edit = freeformEdit(name, fields);
	const paths = edit?.path ? undefined : fileTargets(name, fields);
	const path = paths?.[0] ?? edit?.path;
	if (!path) return undefined;
	const description = firstText(intent, fields.i, fields.intent, fields.title);
	const count = paths?.length ?? edit?.count ?? 0;
	return {
		category: name === "read" ? "read" : "write",
		path,
		countSuffix: count > 1 ? ` (${count} ${name === "ast_edit" ? "paths" : "files"})` : "",
		intent: description && cleanLine(description).trim() !== cleanLine(path).trim() ? description : undefined,
		edit: edit?.first,
	};
}

/** Project only request-side intent, commands and known operation/target fields. */
export function summarizeCompactTool(name: string, args: unknown, intent?: unknown): CompactToolSummary {
	const file = compactFileSummary(name, args, intent);
	if (file) return { detail: join(file.path + file.countSuffix, file.intent), file };
	const fields = asRecord(args) ?? {};
	const description = firstText(intent, fields.i, fields.intent, fields.title);
	const command = firstText(fields.command, name === "eval" ? fields.code : undefined);
	if (command)
		return { detail: description && cleanLine(description) !== cleanLine(command) ? description : "", command };
	return { detail: description ?? fallback(name, fields) };
}
