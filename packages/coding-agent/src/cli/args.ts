/**
 * CLI argument parsing and validation
 */
import * as path from "node:path";
import { $env, APP_NAME, prompt } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import type { MotionMode } from "../config/motion-presets";
import type { ServiceTierOpenAISettingValue } from "../config/service-tier";
import piSystemPrompt from "../prompts/system/pi.md" with { type: "text" };
import type { StructuredSubagentSchemaMode } from "../task/task-details";
import type { ApprovalMode } from "../tools/approval";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { parseCliThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";
import {
	BOOLEAN_FLAGS,
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	isExtensionPathFlag,
	OPTIONAL_FLAGS,
	optionalFlagTakes,
	type ParseDeps,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
	REQUIRED_VALUE_ERRORS,
	STRING_SETTERS,
	type TableFlagFields,
} from "./flag-tables";
import { CliUsageError } from "./usage-error";

export type Mode = "text" | "json" | "rpc" | "acp" | "rpc-ui";

export interface Args extends TableFlagFields {
	profile?: string;
	alias?: string;
	/** Objective for a fresh interactive goal session. */
	goal?: string;
	maxTime?: number;
	maxContext?: true;
	maxUploadBytes?: number;
	warnCost?: number;
	maxCost?: number;
	thinking?: ConfiguredThinkingLevel;
	serviceTier?: ServiceTierOpenAISettingValue;
	resume?: string | true;
	/** `--restore`: resume the session {@link resume} names, then go on with what its last process left unfinished. */
	restore?: boolean;
	mode?: Mode;
	/** Collab link to join at startup (set by the `join` subcommand; no CLI flag). */
	join?: string;
	models?: string[];
	tools?: string[];
	skills?: string[];
	/** The preliminary parse saw `--skill`; an extension may claim it during startup. */
	pendingSkillFlag?: true;
	/** `--only-mcp <names>`: ephemeral `mcp.allowedServers` override — load only these MCP servers. */
	onlyMcp?: string[];
	/** `--spinner-interval <ms>`: ephemeral `tui.spinnerInterval` override for every spinner (0 = static). */
	spinnerInterval?: number;
	/** `--max-fps <n>`: ephemeral `tui.maxFps` override — the ceiling on how often the TUI repaints. */
	maxFps?: number;
	/** `--motion <full|reduced|none>`: ephemeral `tui.motion` override — one switch over every animation. */
	motion?: MotionMode;
	approvalMode?: ApprovalMode;
	/** `--output-schema-mode`; with `--output-schema` the session defaults to `strict`. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	messages: string[];
	fileArgs: string[];
	/** Extension-registered flags this parse recognized — name to value. */
	unknownFlags: Map<string, boolean | string>;
	/**
	 * Flag-shaped tokens matching no built-in or extension flag. The startup parse runs before
	 * extensions load, so the extension-aware reparse decides; whatever remains is a typo and
	 * {@link reportUnrecognizedFlags} fails the launch instead of treating it as a prompt (issue #2459).
	 */
	unrecognizedFlags: string[];
	/**
	 * Usage errors for built-in enum flags given an out-of-set value. Recorded rather than thrown:
	 * a same-named extension flag may shadow the built-in, which only the extension-aware reparse
	 * knows. {@link reportInvalidFlagValues} reports what remains after it.
	 */
	invalidFlagValues: string[];
}

/** Plural suffix for `count` items. */
const plural = (count: number): string => (count === 1 ? "" : "s");

/**
 * Reject a `--goal` launch whose mode or session shape cannot host a fresh interactive goal. Judged
 * on the startup parse, before resume/fork/import resolution leaves side effects behind.
 */
export function validateGoalLaunch(args: Args, interactive: boolean): void {
	if (args.goal === undefined) return;
	if (!interactive) {
		throw new CliUsageError("--goal requires an interactive terminal (not --print or --mode).");
	}
	if (args.continue || args.resume || args.fork || args.fromClaude || args.fromCodex || args.fromAgy) {
		throw new CliUsageError("--goal requires a fresh session (no resume, continue, fork, or import).");
	}
}

/**
 * Reject a `--restore` launch that cannot go on with an interrupted session: it needs the
 * interactive TUI and exactly the session it names. Judged on the startup parse.
 */
export function validateRestoreLaunch(args: Args, interactive: boolean): void {
	if (!args.restore) return;
	if (!interactive) {
		throw new CliUsageError("--restore requires an interactive terminal (not --print or --mode).");
	}
	if (
		args.continue ||
		args.fork ||
		args.fromClaude ||
		args.fromCodex ||
		args.fromAgy ||
		args.noSession ||
		args.goal !== undefined
	) {
		throw new CliUsageError(
			"--restore resumes one existing session (no continue, fork, import, goal, or --no-session).",
		);
	}
}

/** Reject a `--restore` launch carrying a prompt. Runs on the extension-aware reparse, where positionals are settled. */
export function validateRestorePrompt(args: Args): void {
	if (args.restore && (args.messages.length > 0 || args.fileArgs.length > 0)) {
		throw new CliUsageError("--restore takes no prompt: the session goes on with its interrupted turn.");
	}
}

/**
 * Reject startup inputs conflicting with an interactive goal session. Runs on the extension-aware
 * reparse: an extension flag's value can look like a positional prompt to the startup parse.
 */
export function validateGoalStartup(
	args: Args,
	goalEnabled: boolean,
	pipedInput?: string,
	planStartsOnStartup = false,
): void {
	if (args.goal === undefined) return;
	if (args.messages.length > 0 || args.fileArgs.length > 0 || pipedInput !== undefined) {
		throw new CliUsageError("--goal cannot be combined with a positional message, @file, or stdin prompt.");
	}
	if (args.pi) throw new CliUsageError("--goal cannot be combined with --pi.");
	if (args.planYolo || args.noTools) {
		throw new CliUsageError("--goal cannot be combined with --plan-yolo or --no-tools.");
	}
	if (planStartsOnStartup) {
		throw new CliUsageError("--goal cannot be combined with plan.defaultOnStartup; disable startup plan mode first.");
	}
	if (!goalEnabled) {
		throw new CliUsageError("--goal requires goal.enabled to be enabled.");
	}
}

const PARSE_DEPS: ParseDeps = {
	parseThinking: parseCliThinkingLevel,
	normalizeToolNames,
	thinkingEfforts: CLI_THINKING_LEVELS,
};

const WINDOWS_PATH_START_RE =
	/^(?:[A-Za-z]:[\\/]|\\\\[?]\\(?:[A-Za-z]:[\\/]|UNC[\\/])|\\\\[^\\/]+[\\/][^\\/]+[\\/]|\/\/[?]\/(?:[A-Za-z]:\/|UNC\/)|\/\/[^/]+\/[^/]+\/)/;
const WINDOWS_MODULE_PATH_SUFFIX_RE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Index of the last argv token of the path value starting at `start`: an unquoted Windows module
 * path with spaces arrives split across tokens, rejoined until it ends in a module suffix.
 */
function pathValueEnd(flag: string, args: string[], start: number): number {
	let candidate = args[start];
	if (
		!isExtensionPathFlag(flag) ||
		!WINDOWS_PATH_START_RE.test(candidate) ||
		WINDOWS_MODULE_PATH_SUFFIX_RE.test(candidate)
	) {
		return start;
	}
	for (let index = start + 1; index < args.length; index++) {
		const next = args[index];
		if (next === PROFILE_BOOTSTRAP_BOUNDARY_ARG || next.startsWith("-")) break;
		candidate += ` ${next}`;
		if (WINDOWS_MODULE_PATH_SUFFIX_RE.test(candidate)) return index;
	}
	return start;
}

export function parseArgs(inputArgs: string[], extensionFlags?: Map<string, { type: "boolean" | "string" }>): Args {
	// `--option=value` splices into the array and callers reparse the same argv: work on a copy.
	const args = [...inputArgs];
	const result: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
		invalidFlagValues: [],
		sessionDir: $env.PI_CODING_AGENT_SESSION_DIR || undefined,
	};

	// `--` ends option parsing (POSIX end-of-options); everything after it is a literal message.
	let sawSeparator = false;
	let trustedFlagCount = 0;
	let sawToolsFlag = false;
	let sawOutputSchema = false;
	let sawExtensionPath = false;
	for (let i = 0; i < args.length; i++) {
		let arg = args[i];
		if (sawSeparator) {
			result.messages.push(arg);
			continue;
		}
		if (arg === PROFILE_BOOTSTRAP_BOUNDARY_ARG) continue;
		const flagIndex = i;

		// `--flag=value`: splice the value in as the next token; a non-consuming flag leaves it for
		// the post-branch guard to drop, so it never becomes a message.
		let inlineValue = false;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eqIdx = arg.indexOf("=");
			args.splice(i + 1, 0, arg.slice(eqIdx + 1));
			arg = arg.slice(0, eqIdx);
			inlineValue = true;
		}
		const next = i + 1 < args.length ? args[i + 1] : undefined;
		const hasValue = next !== undefined && next !== PROFILE_BOOTSTRAP_BOUNDARY_ARG;
		const valueLike = hasValue && (inlineValue || !next.startsWith("-"));
		if (arg === "--tools") sawToolsFlag = true;
		if ((arg === "--pi" || arg === "--welink") && inlineValue) {
			throw new CliUsageError(`${arg} does not accept a value. Use ${arg} to enable it or omit it to disable it.`);
		}
		if (arg === "--max-context" && (inlineValue || (hasValue && /^\d+k?$/i.test(next.trim())))) {
			throw new CliUsageError(
				"--max-context does not accept a value. Use --max-context alone or put -- before a numeric message.",
			);
		}

		// Extensions may shadow built-ins except startup options applied before extensions load.
		const extFlag =
			arg.startsWith("--") && arg !== "--preset" && arg !== "--pi" && arg !== "--max-context" && arg !== "--welink"
				? extensionFlags?.get(arg.slice(2))
				: undefined;
		if (extFlag) {
			// A standalone `--` stays the end-of-options marker; `--flag=--` passes a literal "--".
			if (extFlag.type === "boolean") {
				result.unknownFlags.set(arg.slice(2), true);
			} else if (next !== undefined && (inlineValue || !next.startsWith("-"))) {
				result.unknownFlags.set(arg.slice(2), args[++i]);
			}
		} else if (Object.hasOwn(STRING_SETTERS, arg)) {
			if (arg === "--skill" && extensionFlags === undefined) result.pendingSkillFlag = true;
			const required = Object.hasOwn(REQUIRED_VALUE_ERRORS, arg);
			const consume = hasValue && (inlineValue || flagConsumesValue(arg, next));
			if (arg === "--trusted-extension" && (consume || !hasValue)) trustedFlagCount++;
			if (arg === "--output-schema") sawOutputSchema = true;
			if (isExtensionPathFlag(arg)) sawExtensionPath = true;
			if (required ? valueLike : consume) {
				const end = pathValueEnd(arg, args, i + 1);
				STRING_SETTERS[arg](result, args.slice(i + 1, end + 1).join(" "), arg, PARSE_DEPS);
				i = end;
			} else if (required) {
				result.invalidFlagValues.push(REQUIRED_VALUE_ERRORS[arg]);
				// The flag-looking token is still its (rejected) value: `--preset --profile work` must
				// not activate a profile.
				if (consume) i++;
			} else if (hasValue && arg !== "--tools" && !EXTENSION_SHADOWABLE_STRING_FLAGS.has(arg)) {
				result.invalidFlagValues.push(`${arg} requires a value.`);
			}
		} else if (Object.hasOwn(OPTIONAL_FLAGS, arg)) {
			const config = OPTIONAL_FLAGS[arg];
			config.set(result, optionalFlagTakes(config, next) ? args[++i] : undefined);
		} else if (arg === "--yellow-welink" && inlineValue) {
			result.invalidFlagValues.push(
				`${arg} does not accept a value. Use ${arg} to enable it or omit it to disable it.`,
			);
		} else if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
			result[BOOLEAN_FLAGS[arg]] = true;
		} else if ((arg === "--profile" || arg === "--alias") && next !== undefined) {
			// Normally stripped by `extractProfileFlags`; kept for direct parseArgs callers.
			result[arg === "--profile" ? "profile" : "alias"] = args[++i];
		} else if (arg.startsWith("@")) {
			const filePath = arg.slice(1);
			const quote = filePath[0];
			const quoted = filePath.length > 1 && (quote === '"' || quote === "'") && filePath.endsWith(quote);
			result.fileArgs.push(quoted ? filePath.slice(1, -1) : filePath);
		} else if (!arg.startsWith("-") || arg === "-") {
			// Plain positional or lone `-` (stdin marker).
			result.messages.push(arg);
		} else if (arg === "--") {
			sawSeparator = true;
		} else {
			// Unrecognized at this parse; the extension-aware reparse decides (issue #2459).
			result.unrecognizedFlags.push(arg);
		}
		// Drop an unconsumed inline value so it does not become a positional message.
		if (inlineValue && i === flagIndex) args.splice(flagIndex + 1, 1);
	}

	if (result.maxContext) {
		const raw = process.env.OMP_MAX_UPLOAD_BYTES;
		if (raw !== undefined) {
			const bytes = Number(raw);
			if (!/^\d+$/.test(raw) || !Number.isSafeInteger(bytes) || bytes <= 0)
				throw new CliUsageError("OMP_MAX_UPLOAD_BYTES requires a positive integer byte count (e.g. 100000).");
			result.maxUploadBytes = bytes;
		}
	}
	if (result.welink && result.export !== undefined) {
		throw new CliUsageError("--welink requires interactive mode and cannot be combined with --export");
	}

	// `--pi` fixes the tool surface and swaps in the shorter base prompt;
	// explicit prompt inputs keep their normal priority.
	if (result.pi) {
		if (result.noTools === true || sawToolsFlag || result.planYolo === true || sawOutputSchema) {
			throw new CliUsageError(
				"--pi fixes the tool surface to read, bash, edit, write, task, wait, and eval; a structured result also needs the yield tool, so --output-schema cannot be combined with --pi. Drop one of --pi, --no-tools, --tools, --plan-yolo, or --output-schema.",
			);
		}
		if (result.prewalk || result.prewalkInto !== undefined) {
			throw new CliUsageError("--pi cannot be combined with --prewalk or --prewalk-into: Prewalk requires todo.");
		}
		if (result.systemPrompt === undefined && result.systemPromptTemplate === undefined) {
			result.systemPrompt = prompt.render(piSystemPrompt, { delegation: true }).trim();
		}
	}
	const extensionCount = (result.extensions?.length ?? 0) + (result.hooks?.length ?? 0);
	if ((result.pi && sawExtensionPath) || (result.noTools && (extensionCount > 0 || trustedFlagCount > 0))) {
		throw new CliUsageError(
			`${result.pi ? "--pi" : "--no-tools"} cannot be combined with --extension, -e, --hook, or --trusted-extension`,
		);
	}
	const trustedFlagSwallowed = [...(result.extensions ?? []), ...(result.hooks ?? [])].some(
		value => value === "--trusted-extension" || value.startsWith("--trusted-extension="),
	);
	if ((result.trustedExtensions?.length ?? 0) !== trustedFlagCount || trustedFlagSwallowed) {
		throw new CliUsageError("--trusted-extension requires a non-empty, non-flag value");
	}
	if (trustedFlagCount > 0 && extensionCount > 0) {
		throw new CliUsageError("--trusted-extension cannot be combined with --extension, -e, or --hook");
	}
	for (const trustedPath of result.trustedExtensions ?? []) {
		if (trustedPath.length === 0) {
			throw new CliUsageError("--trusted-extension requires a non-empty, non-flag value");
		}
		if (!path.isAbsolute(trustedPath)) {
			throw new CliUsageError(`--trusted-extension requires an absolute path: ${trustedPath}`);
		}
	}
	if (result.systemPrompt !== undefined && result.systemPromptTemplate !== undefined) {
		throw new CliUsageError("--system-prompt and --system-prompt-template cannot be combined");
	}
	return result;
}

/**
 * Reject requested tool names absent from the fully discovered (already `--tools`-narrowed) session
 * registry. A missing built-in is reported as unavailable in this session, never as unknown.
 */
export function validateToolNames(requested: readonly string[] | undefined, known: readonly string[]): void {
	if (!requested) return;
	const knownNames = new Set(known);
	const missing = requested.filter(name => !knownNames.has(name));
	if (missing.length === 0) return;
	const builtinNames = new Set<string>(BUILTIN_TOOL_NAMES);
	const unavailable = missing.filter(name => builtinNames.has(name));
	const unknown = missing.filter(name => !builtinNames.has(name));
	const lines: string[] = [];
	if (unknown.length > 0) {
		lines.push(`Unknown tool${plural(unknown.length)} in --tools: ${unknown.join(", ")}.`);
		const otherRegistered = known.filter(name => !builtinNames.has(name));
		lines.push(
			`Built-in tools: ${BUILTIN_TOOL_NAMES.join(", ")}.` +
				(otherRegistered.length > 0 ? ` Other registered tools: ${otherRegistered.join(", ")}.` : ""),
		);
	}
	if (unavailable.length > 0) {
		lines.push(`Built-in tool${plural(unavailable.length)} unavailable in this session: ${unavailable.join(", ")}.`);
	}
	throw new CliUsageError(lines.join("\n"));
}

type Write = (text: string) => void;
const writeStderr: Write = text => {
	process.stderr.write(text);
};

function writeUsageError(write: Write, message: string): void {
	write(`${chalk.red(`Error: ${message}`)}\n`);
	write(`Run \`${APP_NAME} --help\` for available flags.\n`);
}

/** Write an error listing the unrecognized flags; `true` when there were any (caller exits non-zero). */
export function reportUnrecognizedFlags(args: Pick<Args, "unrecognizedFlags">, write: Write = writeStderr): boolean {
	const flags = args.unrecognizedFlags;
	if (flags.length === 0) return false;
	writeUsageError(write, `unknown flag${plural(flags.length)}: ${flags.join(", ")}`);
	return true;
}

/** Write one error per rejected built-in flag value; `true` when there were any. Run on the extension-aware parse. */
export function reportInvalidFlagValues(args: Pick<Args, "invalidFlagValues">, write: Write = writeStderr): boolean {
	for (const message of args.invalidFlagValues) write(`${chalk.red(`Error: ${message}`)}\n`);
	return args.invalidFlagValues.length > 0;
}

/** Emit a clean CLI usage error without an internal stack trace. */
export function reportCliUsageError(error: unknown, write: Write = writeStderr): boolean {
	if (!(error instanceof CliUsageError)) return false;
	writeUsageError(write, error.message);
	return true;
}
