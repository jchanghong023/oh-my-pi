/**
 * Bootstrap-time argv preparser for the global `--profile` / `--alias` flags.
 *
 * Profile selection MUST happen before any module reads `getAgentDir()` (notably
 * `@oh-my-pi/pi-utils/env`, which eagerly loads `.env` from the agent directory
 * during its own import). The full `parseArgs` from `./args.ts` lives downstream
 * of those imports, so we can't rely on it for profile bootstrap — we have to
 * crack open argv before the lazy command modules load.
 *
 * Because of that, this preparser must respect the same value-consumption
 * contract as `args.ts`: known string-valued flags usually consume the next
 * token even when it starts with `-`, except for string flags that can be
 * shadowed by preloaded boolean extensions (e.g. `--plan` and `--skill`).
 * Optional-value flags (`--resume`, `--session`, `--restore`, `-r`) consume
 * only value-like tokens. Without this, `omp --system-prompt --profile foo`
 * could activate profile `foo` instead of passing `--profile` to the system prompt.
 *
 * The shared classification lives in {@link ./flag-tables}, imported below,
 * so the bootstrap and `args.ts` reference one source of truth instead of
 * maintaining parallel constants.
 *
 * An unclassified bare long option (one not in any flag table) is treated as a
 * possible extension string flag, but the bootstrap mirrors `parseArgs`'
 * extension-flag rules ({@link ./args}): a string extension flag consumes its
 * successor ONLY when that successor is value-like (does not start with `-`), and
 * a boolean extension flag consumes nothing. So the successor is forwarded
 * untouched (and never read as a global `--profile`/`--alias`) only when it is
 * value-like; a flag-looking successor is left for normal processing, so
 * `omp --some-ext-flag --profile work` still selects a profile. Known value-less
 * launch flags ({@link VALUELESS_FLAGS}) are exempt so a trailing profile after
 * them also activates (`omp --print --profile work`).
 */

import { LAUNCH_FLAG_COMMANDS, leadingSubcommandIndex } from "../cli-commands";
import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	isUnknownLongValueCandidate,
	OPTIONAL_VALUE_FLAGS,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
} from "./flag-tables";

function needsBoundaryAfterGlobalStrip(stripped: readonly string[]): boolean {
	const previous = stripped[stripped.length - 1];
	return (
		previous !== undefined &&
		(OPTIONAL_VALUE_FLAGS.has(previous) ||
			EXTENSION_SHADOWABLE_STRING_FLAGS.has(previous) ||
			isUnknownLongValueCandidate(previous))
	);
}

export interface ProfileBootstrapResult {
	argv: string[];
	profile?: string;
	aliasName?: string;
	cwd?: string;
	/** The session `--resume`/`--session`/`-r`/`--restore` names (ID prefix or path); its file may pick the profile. */
	resume?: string;
}

/**
 * Strip `--profile` / `--alias` from argv while preserving the surrounding
 * argument structure, returning the residual argv to hand to the launch parser
 * and the captured flag values.
 *
 * Global flag extraction stops at the same subcommand boundary as the
 * dispatcher, including after leading launch flags. For a command that owns
 * its own flags (e.g. `grep`), everything from that token is forwarded verbatim
 * so its flags and positionals are never stolen (`omp grep --profile <path>` greps for
 * `--profile`; it does not select a profile). `launch` and `acp` are explicit
 * spellings of launch-shaped commands, so `omp launch --profile work` and
 * `omp acp --profile work` still select profile `work`.
 *
 * Throws when either flag is supplied without a value.
 */
export function extractProfileFlags(argv: readonly string[]): ProfileBootstrapResult {
	const stripped: string[] = [];
	let profile: string | undefined;
	let aliasName: string | undefined;
	let sawPositional = false;
	let cwd: string | undefined;
	let resume: string | undefined;
	let insertBoundaryBeforeNextValue = false;
	let index = 0;
	for (; index < argv.length; index += 1) {
		const arg = argv[index];

		if (insertBoundaryBeforeNextValue) {
			if (!arg.startsWith("-")) {
				stripped.push(PROFILE_BOOTSTRAP_BOUNDARY_ARG);
			}
			insertBoundaryBeforeNextValue = false;
		}

		// `--` ends option processing. Anything that follows is forwarded verbatim
		// so users can pass arbitrary tokens (including a literal `--profile`) to
		// downstream tools without the bootstrap stealing them.
		if (arg === "--") break;

		if (arg === "--profile" || arg === "-P") {
			const value = argv[index + 1];
			if (!value || value.startsWith("-")) {
				throw new Error(`${arg} requires a profile name`);
			}
			profile = value;
			insertBoundaryBeforeNextValue = needsBoundaryAfterGlobalStrip(stripped);
			index += 1;
			continue;
		}
		if (arg.startsWith("--profile=")) {
			const value = arg.slice("--profile=".length);
			if (!value) {
				throw new Error("--profile requires a profile name");
			}
			profile = value;
			insertBoundaryBeforeNextValue = needsBoundaryAfterGlobalStrip(stripped);
			continue;
		}
		if (arg === "--alias") {
			const value = argv[index + 1];
			if (!value || value.startsWith("-")) {
				throw new Error("--alias requires a command name");
			}
			aliasName = value;
			insertBoundaryBeforeNextValue = needsBoundaryAfterGlobalStrip(stripped);
			index += 1;
			continue;
		}
		if (arg.startsWith("--alias=")) {
			const value = arg.slice("--alias=".length);
			if (!value) {
				throw new Error("--alias requires a command name");
			}
			aliasName = value;
			insertBoundaryBeforeNextValue = needsBoundaryAfterGlobalStrip(stripped);
			continue;
		}

		// Use the dispatcher's value-consumption rules, including for a string
		// value that looks like a flag and an extension flag's value-like successor.
		stripped.push(arg);
		const inlineIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const inlineFlag = inlineIndex > 0 ? arg.slice(0, inlineIndex) : undefined;
		if (inlineFlag === "--cwd") cwd = arg.slice(inlineIndex + 1);
		if (inlineFlag !== undefined && OPTIONAL_VALUE_FLAGS.has(inlineFlag)) {
			// An empty inline value is a bare selector in parseArgs: it opens the picker
			// and clears a previously named session. A bare/empty `--restore` keeps it.
			const value = arg.slice(inlineIndex + 1);
			if (value.length > 0) resume = value;
			else if (inlineFlag !== "--restore") resume = undefined;
		}
		if (flagConsumesValue(arg, argv[index + 1])) {
			stripped.push(argv[++index]);
			if (arg === "--cwd") cwd = argv[index];
			if (OPTIONAL_VALUE_FLAGS.has(arg)) resume = argv[index];
		} else {
			if (OPTIONAL_VALUE_FLAGS.has(arg) && arg !== "--restore") resume = undefined;
			if (!sawPositional && !arg.startsWith("-")) {
				// Scan the prefix after stripping profile flags, just as dispatch
				// will see it. Later positionals cannot start a subcommand.
				sawPositional = true;
				if (LAUNCH_FLAG_COMMANDS[arg] !== true && leadingSubcommandIndex(stripped) === stripped.length - 1) {
					index += 1;
					break;
				}
			}
		}
	}

	for (; index < argv.length; index += 1) stripped.push(argv[index]);

	return {
		argv: stripped,
		profile,
		aliasName,
		...(cwd !== undefined && { cwd }),
		...(resume !== undefined && { resume }),
	};
}
