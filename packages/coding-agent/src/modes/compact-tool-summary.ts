import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, truncate as truncateToWidth } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { patchInputPaths } from "@oh-my-pi/pi-utils/edit-input-paths";
import { splitMagicSections } from "../edit/magic-sections";
import {
	getEditInputPaths,
	getEditInputTarget,
	getPatchInputMode,
	type InspectedInputEntry,
} from "../tools/details/edit";
import { fieldQuestions } from "../tools/html-form/data";
import { parseHtmlForm } from "../tools/html-form/parse";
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

function fieldsOf(value: unknown): Fields {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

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
	return truncateToWidth(comparable(value), TRUNCATE_LENGTHS.LONG);
}

function stringList(value: unknown, kind: string): string | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const first = short(value.find((item): item is string => typeof item === "string" && !!item.trim()));
	if (!first) return undefined;
	return value.length > 1 ? `${first} (${value.length} ${kind})` : first;
}

function taskItem(value: unknown): string | undefined {
	const item = fieldsOf(value);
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
	const paths = stringList(fields.paths, "paths");
	let ops: string | undefined;
	if (Array.isArray(fields.ops) && fields.ops.length) {
		for (const item of fields.ops) {
			const pattern = short(text(fieldsOf(item).pat));
			if (pattern) {
				ops = `${pattern} (${fields.ops.length} ops)`;
				break;
			}
		}
	}
	return join(paths, ops);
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
			return firstText(fields.path, fields.file_path, fields.target) ?? "";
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

function comparable(value: string): string {
	return replaceTabs(sanitizeText(stripEscapes(value))).replace(/[\r\n]+/g, " ");
}

/** Request-side file targets of the tools that actually report file operations. */
function fileTargets(name: string, fields: Fields): string[] {
	if (name !== "read" && name !== "write" && name !== "edit" && name !== "apply_patch" && name !== "ast_edit")
		return [];
	const single = firstText(fields.path, fields.file_path, fields.target);
	if (name === "ast_edit") {
		const paths = Array.isArray(fields.paths)
			? fields.paths.filter((item): item is string => typeof item === "string" && !!item.trim())
			: [];
		if (paths.length) return paths;
	}
	if (single) return [single];
	if (Array.isArray(fields.files)) {
		return fields.files.flatMap(item => {
			if (typeof item === "string") return item.trim() ? [item] : [];
			const nested = fieldsOf(item);
			const path = firstText(nested.path, nested.file, nested.file_path);
			return path ? [path] : [];
		});
	}
	return [];
}

/** Resolve a freeform edit once per args snapshot for both compact projections. */
const editTargets = new WeakMap<Fields, { input: string; paths: string[]; first?: InspectedInputEntry }>();

function freeformEdit(name: string, fields: Fields) {
	if (name !== "edit" && name !== "apply_patch") return undefined;
	const input = firstText(fields.input, fields._input);
	if (!input) return undefined;
	const cached = editTargets.get(fields);
	if (cached?.input === input) return cached;
	const patch = getPatchInputMode(input);
	const magic = name === "edit" && patch === undefined && input.trimStart().startsWith("# ");
	const first = magic ? undefined : getEditInputTarget(fields, input);
	const paths = magic
		? [...new Set(splitMagicSections(input).runs.map(run => run.path))]
		: patch === undefined
			? getEditInputPaths(input).filter(path => path !== first?.rename)
			: [...new Set(patchInputPaths(input))].filter(path => path !== first?.rename);
	const result = { input, paths, first };
	editTargets.set(fields, result);
	return result;
}

/** Project only request-side intent, commands and known operation/target fields. */
export function summarizeCompactTool(
	name: string,
	args: unknown,
	intent?: unknown,
	operation?: string,
): CompactToolSummary {
	const fields = fieldsOf(args);
	const description = firstText(intent, fields.i, fields.intent, fields.title);
	const edit = freeformEdit(name, fields);
	const paths = edit?.paths.length ? edit.paths : fileTargets(name, fields);
	const path = paths[0];
	if (path) {
		const targetIntent =
			description && comparable(description).trim() !== comparable(path).trim() ? description : undefined;
		const countSuffix = paths.length > 1 ? ` (${paths.length} ${name === "ast_edit" ? "paths" : "files"})` : "";
		return {
			detail: join(path + countSuffix, targetIntent),
			file: {
				category: name === "read" ? "read" : "write",
				path,
				countSuffix,
				intent: targetIntent,
				edit: edit?.first,
			},
		};
	}
	const command = firstText(operation, fields.command, name === "eval" ? fields.code : undefined);
	if (command)
		return { detail: description && comparable(description) !== comparable(command) ? description : "", command };
	return { detail: description ?? fallback(name, fields) };
}
