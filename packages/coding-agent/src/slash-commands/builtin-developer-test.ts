import { prompt } from "@oh-my-pi/pi-utils";
import {
	BUNDLED_DEVELOPER_TEST_NAMESPACE,
	getDeveloperTestAgentRoot,
} from "../extensibility/plugins/developer-test-agent";
import cloudFixTemplate from "../prompts/developer-test-agent/cloud-dt-fix.md" with { type: "text" };
import delegationTemplate from "../prompts/developer-test-agent/dt.md" with { type: "text" };
import dirTemplate from "../prompts/developer-test-agent/generate-dt-dir.md" with { type: "text" };
import filesTemplate from "../prompts/developer-test-agent/generate-dt-files.md" with { type: "text" };
import incrementalTemplate from "../prompts/developer-test-agent/incremental-dt.md" with { type: "text" };
import errorHandlingShared from "../prompts/developer-test-agent/shared-dt-error-handling.md" with { type: "text" };
import fallbackDoneShared from "../prompts/developer-test-agent/shared-dt-fallback-done.md" with { type: "text" };
import filterJavaShared from "../prompts/developer-test-agent/shared-dt-filter-java.md" with { type: "text" };
import filterRestShared from "../prompts/developer-test-agent/shared-dt-filter-rest.md" with { type: "text" };
import reportResultsShared from "../prompts/developer-test-agent/shared-dt-report-results.md" with { type: "text" };
import serialOpeningShared from "../prompts/developer-test-agent/shared-dt-serial-opening.md" with { type: "text" };
import { usage } from "./helpers/parse";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec } from "./types";

/** Cloud-fix entry points that require a specific external CLI. */
export const DEVELOPER_TEST_CLOUD_TOOLS = {
	codecov: "codecovcli",
	codecheck: "codecheck",
} as const;

const SUBCOMMANDS = [
	{ name: "generate", description: "Generate unit tests (full pipeline including fix/coverage/assertion review)" },
	{ name: "fix", description: "Fix compilation or failing unit tests" },
	{ name: "coverage", description: "Analyze coverage and raise it to the requested threshold" },
	{ name: "review", description: "Review assertion quality and validity" },
	{ name: "report", description: "Produce a unit-test execution and coverage report" },
	{ name: "cloud-fix", description: "Repair Java cloud gate results (MR, CodeCov, or testcodecheck)", usage: "<url>" },
] as const;

type Intent = (typeof SUBCOMMANDS)[number]["name"];

const SKILL_BY_INTENT: Readonly<Record<Exclude<Intent, "cloud-fix">, string>> = {
	generate: "generate-ut",
	fix: "fix-ut",
	coverage: "improve-coverage",
	review: "improve-validity",
	report: "test-report",
};

const INTENT_ALIASES: Readonly<Record<string, Intent>> = {
	gen: "generate",
	cov: "coverage",
	assert: "review",
	assertion: "review",
	assertions: "review",
	"assertion-review": "review",
	reports: "report",
	cloudfix: "cloud-fix",
};

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
	python: "Python",
	py: "Python",
	java: "Java",
	c: "C/C++",
	cc: "C/C++",
	cpp: "C/C++",
	"c++": "C/C++",
	cxx: "C/C++",
	go: "Go",
	golang: "Go",
};

const USAGE = [
	"Developer Test Agent — Python, Java, C/C++, Go.",
	"",
	"  /dt generate <request>     Generate tests (generate → fix → coverage → review → report)",
	"  /dt fix <request>          Fix compilation errors or failing tests",
	"  /dt coverage <request>     Analyze coverage and raise it to the threshold",
	"  /dt review <request>       Review assertion validity",
	"  /dt report <request>       Produce an execution and coverage report",
	"  /dt cloud-fix <url>        Repair Java cloud gate results",
	"  /dt <request>              Delegate the request; the agent selects language and intent",
	"",
	"Options: --lang python|java|c|cpp|go   Force the target language.",
	"Cloud gates require codecovcli (MR / CodeCov) or codecheck (testcodecheck).",
].join("\n");

const LANGUAGE_OPTION_TOKEN = /^--(?:lang|language)(?:=(.*))?$/i;
const LANGUAGE_OPTION_ERROR = "Expected exactly one --lang/--language option with a value.";

/** A `parseCommandArgs` token with the raw input span it came from. */
interface RawArgument {
	value: string;
	/** Index of the token's first raw character, its opening quote included. */
	start: number;
	/** Index just past the token's last raw character, its closing quote included. */
	end: number;
}

/** Index of the quote that ends the argument opened at `open`, or -1 when none does. */
function findClosingQuote(input: string, open: number): number {
	const quote = input[open];
	for (let i = open + 1; i < input.length; i++) {
		const next = input[i + 1];
		if (input[i] === quote && (next === undefined || next === " " || next === "\t")) return i;
	}
	return -1;
}

/**
 * `parseCommandArgs` tokens with their raw spans: `/dt` forwards the request
 * verbatim, so only an option's own characters may be cut. Quoting follows the
 * same rule, which keeps a `--lang` quoted into the request as request text.
 */
function rawArguments(input: string): RawArgument[] {
	const args: RawArgument[] = [];
	let value = "";
	let start = -1;
	let end = -1;
	const flush = () => {
		if (!value) return;
		args.push({ value, start, end });
		value = "";
		start = -1;
		end = -1;
	};
	for (let i = 0; i < input.length; i++) {
		const char = input[i]!;
		if ((char === '"' || char === "'") && (!value || value.endsWith("="))) {
			if (start === -1) start = i;
			const close = findClosingQuote(input, i);
			if (close === -1) {
				value += char;
			} else {
				value += input.slice(i + 1, close);
				i = close;
			}
			end = i + 1;
		} else if (char === " " || char === "\t") {
			flush();
		} else {
			if (start === -1) start = i;
			value += char;
			end = i + 1;
		}
	}
	flush();
	return args;
}

/**
 * `--lang`/`--language` anywhere in the argument string, cut out before dispatch.
 *
 * Only the option's own raw characters are removed, so the request reaches the
 * agent with its quotes, repeated spaces, and newlines untouched. A `--lang`
 * quoted as part of the request (`/dt fix "check --lang behavior"`) is text.
 */
function extractLanguage(input: string): { request: string; language?: string } | { error: string } {
	const tokens = rawArguments(input);
	const options: Array<{ index: number; inline?: string }> = [];
	for (let index = 0; index < tokens.length; index++) {
		const match = LANGUAGE_OPTION_TOKEN.exec(tokens[index]!.value);
		if (match) options.push({ index, inline: match[1] });
	}
	if (options.length === 0) return { request: input };
	if (options.length > 1) return { error: LANGUAGE_OPTION_ERROR };
	const [option] = options;
	const optionToken = tokens[option.index]!;
	const valueToken = option.inline === undefined ? tokens[option.index + 1] : undefined;
	const value = option.inline ?? valueToken?.value;
	if (value === undefined || value === "") return { error: LANGUAGE_OPTION_ERROR };
	const language = LANGUAGE_ALIASES[value.toLowerCase()];
	if (!language) {
		const expected = Object.keys(LANGUAGE_ALIASES).join("|");
		return { error: `Unknown --lang value "${value}". Expected one of: ${expected}.` };
	}
	// The spaces or tabs after the option separated it from the request; dropping
	// them keeps `fix --lang py "a  b"` from gaining a double space.
	let end = valueToken?.end ?? optionToken.end;
	while (input[end] === " " || input[end] === "\t") end++;
	return { request: input.slice(0, optionToken.start) + input.slice(end), language };
}

function parseIntent(input: string): { intent?: Intent; request: string } {
	const trimmed = input.trim();
	if (!trimmed) return { request: "" };
	const space = trimmed.search(/\s/);
	const first = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
	const intent = SUBCOMMANDS.find(subcommand => subcommand.name === first)?.name ?? INTENT_ALIASES[first];
	if (!intent) return { request: trimmed };
	return { intent, request: space === -1 ? "" : trimmed.slice(space + 1).trim() };
}

/** Classify a cloud link exactly as the bundled cloud-fix workflow does. */
export function requiredCloudTool(value: string): string | { error: string } {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return { error: `Invalid cloud link: ${value}` };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { error: `Cloud link must use http or https: ${value}` };
	}
	const pathname = url.pathname.replace(/\/+$/, "");
	if (/\/merge_requests\/\d+$/.test(pathname) || /\/code-cov-web\/dtReport\/[^/]+$/.test(pathname)) {
		return DEVELOPER_TEST_CLOUD_TOOLS.codecov;
	}
	return DEVELOPER_TEST_CLOUD_TOOLS.codecheck;
}

function cloudToolMissingMessage(tool: string): string {
	return [
		`developer-test-agent: missing required tool "${tool}"`,
		"Cloud repair was not started; no cloud result is claimed.",
		"Install and expose the tool on PATH, then retry.",
	].join("\n");
}

const FILES_USAGE = "Usage: /generate-dt-files <file>...";
const DIR_USAGE = "Usage: /generate-dt-dir <directory>";
const INCREMENTAL_USAGE = "Usage: /incremental-dt [--base <branch>]";
const CLOUD_FIX_USAGE = "Usage: /cloud-dt-fix <url>";
const DEFAULT_BASE = "origin/当前分支名";
const BASE_OPTION = /(?:^|\s)--base(?:\s|=|$)/;
const BASE_VALUE = /(?:^|\s)--base(?:=|\s+)(\S+)/g;

/** Split `--base <branch>` out of `/incremental-dt` arguments; the workflow resolves the default itself. */
export function parseIncrementalArgs(input: string): { request: string; base: string } | { error: string } {
	const values = [...input.matchAll(BASE_VALUE)].map(match => match[1]!);
	if (values.length > 1) return { error: "Expected at most one --base option." };
	// `--base --other` must not forward the next option as a branch to `git diff`.
	if (values.some(value => value.startsWith("-"))) return { error: "Missing value for --base." };
	if (values.length === 0) {
		if (BASE_OPTION.test(input)) return { error: "Missing value for --base." };
		const request = input.trim();
		const unknown = request.split(/\s+/).find(token => token.startsWith("--"));
		if (unknown) return { error: `Unknown option: ${unknown}` };
		return { request, base: DEFAULT_BASE };
	}
	let request = input;
	for (const match of input.matchAll(BASE_VALUE)) request = request.replace(match[0], " ");
	request = request.trim();
	if (BASE_OPTION.test(request)) return { error: "Missing value for --base." };
	const unknown = request.split(/\s+/).find(token => token.startsWith("--"));
	if (unknown) return { error: `Unknown option: ${unknown}` };
	return { request, base: values[0]! };
}

/** Fill the shared batch-workflow anchors (`{% block … %}`) from `prompts/developer-test-agent/shared-dt-*.md`. */
function renderBatch(
	template: string,
	context: Record<string, unknown>,
	fills: Readonly<Record<string, string | prompt.Fragment>>,
): string {
	const document = prompt.doc(template, context);
	for (const [name, part] of Object.entries(fills)) document.block(name).replace(part);
	return document.render();
}

function batchFills(todoExample: string) {
	return {
		filterJava: filterJavaShared,
		filterRest: filterRestShared,
		serialOpening: serialOpeningShared,
		fallbackDone: prompt.fragment(fallbackDoneShared, { todoExample }),
		errorHandling: errorHandlingShared,
		reportResults: reportResultsShared,
	};
}

function batchHandler(template: string, usageText: string, todoExample: string) {
	return async (command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> => {
		const request = command.args.trim();
		if (!request) return usage(usageText, runtime);
		return { prompt: renderBatch(template, { rawArguments: request }, batchFills(todoExample)) };
	};
}

async function renderCloudFix(
	request: string,
	runtime: SlashCommandRuntime,
	usageText: string = USAGE,
): Promise<SlashCommandResult> {
	const tool = requiredCloudTool(request);
	if (typeof tool !== "string") return usage(`${tool.error}\n\n${usageText}`, runtime);
	if (!Bun.which(tool)) return usage(cloudToolMissingMessage(tool), runtime);
	let pluginRoot: string;
	try {
		pluginRoot = (await getDeveloperTestAgentRoot(runtime.settings.getAgentDir())).replaceAll("\\", "/");
	} catch {
		return usage(
			`developer-test-agent resources are unavailable; no cloud repair was started.\n\n${usageText}`,
			runtime,
		);
	}
	return { prompt: prompt.render(cloudFixTemplate, { pluginRoot, rawArguments: request }) };
}

async function dispatchCloudFix(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const request = command.args.trim();
	if (!request) return usage(CLOUD_FIX_USAGE, runtime);
	return renderCloudFix(request, runtime, CLOUD_FIX_USAGE);
}

async function dispatchIncremental(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const parsed = parseIncrementalArgs(command.args);
	if ("error" in parsed) return usage(`${parsed.error}\n\n${INCREMENTAL_USAGE}`, runtime);
	return {
		prompt: renderBatch(
			incrementalTemplate,
			{ rawArguments: parsed.request, base: parsed.base },
			{
				filterJava: filterJavaShared,
				serialOpening: serialOpeningShared,
				fallbackDone: prompt.fragment(fallbackDoneShared, { todoExample: "为 src/OrderService.java 生成增量测试" }),
				errorHandling: errorHandlingShared,
			},
		),
	};
}

async function dispatch(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const language = extractLanguage(command.args);
	if ("error" in language) return usage(`${language.error}\n\n${USAGE}`, runtime);

	const { intent, request } = parseIntent(language.request);
	const loweredRequest = language.request.toLowerCase();
	if (loweredRequest === "help" || loweredRequest === "--help") {
		await runtime.output(USAGE);
		return;
	}
	if (!language.request) {
		await runtime.output(USAGE);
		return;
	}

	if (intent === "cloud-fix") {
		if (language.language && language.language !== "Java") {
			return usage(`Cloud gate repair supports Java only; --lang was ${language.language}.\n\n${USAGE}`, runtime);
		}
		if (!request) {
			return usage(`Missing required <url> after /dt cloud-fix.\n\n${USAGE}`, runtime);
		}
		return renderCloudFix(request, runtime);
	}

	if (intent && !request) return usage(`Missing request after /dt ${intent}.\n\n${USAGE}`, runtime);

	const skill = intent ? SKILL_BY_INTENT[intent] : "";
	return {
		prompt: prompt.render(delegationTemplate, {
			skill,
			language: language.language ?? "",
			rawArguments: request,
		}),
	};
}

/** `/dt` — manual Developer Test Agent entry; registration is wired by the command registry. */
export const BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "dt",
		icon: "skill",
		description: `Delegate manual unit-test work to the bundled ${BUNDLED_DEVELOPER_TEST_NAMESPACE} agent`,
		allowArgs: true,
		subcommandOptional: true,
		subcommands: SUBCOMMANDS.map(subcommand => ({ ...subcommand })),
		handle: dispatch,
	},
	{
		name: "generate-dt-files",
		icon: "skill",
		description: "Generate unit tests for selected files in sequence and report the results",
		allowArgs: true,
		handle: batchHandler(filesTemplate, FILES_USAGE, "为 src/core/OrderService.cpp 生成单元测试"),
	},
	{
		name: "generate-dt-dir",
		icon: "skill",
		description: "Generate unit tests for a directory one file at a time and report the results",
		allowArgs: true,
		handle: batchHandler(dirTemplate, DIR_USAGE, "为 src/core/OrderService.cpp 全量生成单元测试"),
	},
	{
		name: "incremental-dt",
		icon: "skill",
		description: "Generate unit tests for local changes or changes against a branch and report the results",
		allowArgs: true,
		handle: dispatchIncremental,
	},
	{
		name: "cloud-dt-fix",
		icon: "skill",
		description: "Fix unit tests and improve coverage using cloud results (requires codecovcli or codecheck)",
		allowArgs: true,
		handle: dispatchCloudFix,
	},
];
