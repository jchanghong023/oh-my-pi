/**
 * Top-level CLI command table.
 *
 * Lives in its own module (importable without side effects) so that tests can
 * inspect the registered subcommands without triggering the side-effectful
 * top-level await in `cli.ts`. Adding a new subcommand here is enough to make
 * `runCli` route to it instead of forwarding the argv as a prompt to
 * `launch` — see #1496 for the original "args silently leak to the LLM"
 * regression that motivated the split.
 */
import * as path from "node:path";
import type { CommandEntry } from "@oh-my-pi/pi-utils/cli";
import { getAccessibleCwd } from "@oh-my-pi/pi-utils/dirs";
import * as commandHelp from "./cli/command-help";
import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	OPTIONAL_VALUE_FLAGS,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
	STRING_VALUE_FLAGS,
	VALUELESS_FLAGS,
} from "./cli/flag-tables";
import type * as LaunchHelp from "./commands/launch-help";
import type * as SuperpowersCommand from "./commands/superpowers";
import type * as YellowWeLink from "./commands/yellow-welink";

function loadLaunchHelp(): typeof LaunchHelp.launchHelp {
	const module: typeof LaunchHelp = require("./commands/launch-help");
	return module.launchHelp;
}

// This workflow command stays off the startup module graph: its runtime loads
// only when dispatched, not for root help or other commands.
function loadSuperpowersCommand(): Promise<typeof SuperpowersCommand.default> {
	const module: typeof SuperpowersCommand = require("./commands/superpowers");
	return Promise.resolve(module.default);
}

export const commands: CommandEntry[] = [
	{
		name: "launch",
		load: () => import("./commands/launch").then(m => m.default),
		get help() {
			return loadLaunchHelp();
		},
	},
	{
		name: "acp",
		load: () => import("./commands/acp").then(m => m.default),
		help: commandHelp.acpHelp,
	},
	{
		name: "auth",
		load: () => import("./commands/auth").then(m => m.default),
		help: commandHelp.authHelp,
	},
	{
		name: "auth-broker",
		load: () => import("./commands/auth-broker").then(m => m.default),
		help: commandHelp.authBrokerHelp,
	},
	{
		name: "auth-gateway",
		load: () => import("./commands/auth-gateway").then(m => m.default),
		help: commandHelp.authGatewayHelp,
	},
	{
		name: "agents",
		load: () => import("./commands/agents").then(m => m.default),
		help: commandHelp.agentsHelp,
	},
	{
		name: "anonymize",
		load: () => import("./commands/anonymize").then(m => m.default),
		help: commandHelp.anonymizeHelp,
	},
	{
		name: "bench",
		load: () => import("./commands/bench").then(m => m.default),
		help: commandHelp.benchHelp,
	},
	{
		name: "browser-relay",
		load: () => import("./commands/browser-relay").then(m => m.default),
		help: commandHelp.browserRelayHelp,
	},
	{
		name: "cleanse",
		load: () => import("./commands/cleanse").then(m => m.default),
		help: commandHelp.cleanseHelp,
	},
	{
		name: "collab",
		// Keep implementation imports behind the command boundary: this table is
		// also imported before profile bootstrap and by native-free worker entries.
		load: () => import("./commands/collab").then(m => m.default),
		help: commandHelp.collabHelp,
	},
	{
		name: "commit",
		load: () => import("./commands/commit").then(m => m.default),
		help: commandHelp.commitHelp,
	},
	{
		name: "completions",
		load: () => import("./commands/completions").then(m => m.default),
		help: commandHelp.completionsHelp,
	},
	{
		name: "__complete",
		load: () => import("./commands/complete").then(m => m.default),
		help: commandHelp.completeHelp,
	},
	{
		name: "compress",
		load: () => import("./commands/compress").then(m => m.default),
		help: commandHelp.compressHelp,
	},
	{
		name: "config",
		load: () => import("./commands/config").then(m => m.default),
		help: commandHelp.configHelp,
	},
	{
		name: "debug",
		load: () => import("./commands/debug").then(m => m.default),
		help: commandHelp.debugHelp,
	},
	{
		name: "dry-balance",
		load: () => import("./commands/dry-balance").then(m => m.default),
		help: commandHelp.dryBalanceHelp,
	},
	{
		name: "find",
		load: () => import("./commands/find").then(m => m.default),
		help: commandHelp.findHelp,
	},
	{
		name: "gc",
		load: () => import("./commands/gc").then(m => m.default),
		help: commandHelp.gcHelp,
	},
	{
		name: "grep",
		load: () => import("./commands/grep").then(m => m.default),
		help: commandHelp.grepHelp,
	},
	{
		name: "gallery",
		load: () => import("./commands/gallery").then(m => m.default),
		help: commandHelp.galleryHelp,
	},
	{
		name: "git",
		load: () => import("./commands/git").then(m => m.default),
		help: commandHelp.gitHelp,
	},
	{
		name: "grievances",
		load: () => import("./commands/grievances").then(m => m.default),
		help: commandHelp.grievancesHelp,
	},
	{
		name: "images",
		load: () => import("./commands/images").then(m => m.default),
		aliases: ["img"],
		help: commandHelp.imagesHelp,
	},
	{
		name: "if-bench",
		load: () => import("./commands/if-bench").then(m => m.default),
		help: commandHelp.ifBenchHelp,
	},
	{
		name: "wm-bench",
		load: () => import("./commands/wm-bench").then(m => m.default),
		help: commandHelp.wmBenchHelp,
	},
	{
		name: "size-bench",
		load: () => import("./commands/size-bench").then(m => m.default),
		help: commandHelp.sizeBenchHelp,
	},
	{
		name: "install",
		load: () => import("./commands/install").then(m => m.default),
		help: commandHelp.installHelp,
	},
	{
		name: "join",
		load: () => import("./commands/join").then(m => m.default),
		help: commandHelp.joinHelp,
	},
	{
		name: "login",
		load: () => import("./commands/login").then(m => m.default),
		help: commandHelp.loginHelp,
	},
	{
		name: "models",
		load: () => import("./commands/models").then(m => m.default),
		help: commandHelp.modelsHelp,
	},
	{
		name: "mv",
		load: () => import("./commands/mv").then(m => m.default),
		help: commandHelp.mvHelp,
	},
	{
		name: "plugin",
		load: () => import("./commands/plugin").then(m => m.default),
		aliases: ["plugins"],
		help: commandHelp.pluginHelp,
	},
	{
		name: "predict",
		load: () => import("./commands/predict").then(m => m.default),
		help: commandHelp.predictHelp,
	},
	{
		name: "ps",
		load: () => import("./commands/ps").then(m => m.default),
		help: commandHelp.psHelp,
	},
	{
		name: "say",
		load: () => import("./commands/say").then(m => m.default),
		help: commandHelp.sayHelp,
	},
	{
		name: "clip",
		load: () => import("./commands/clip").then(m => m.default),
		help: commandHelp.clipHelp,
	},
	{
		name: "play",
		load: () => import("./commands/play").then(m => m.default),
		help: commandHelp.playHelp,
	},
	{
		name: "share",
		load: () => import("./commands/share").then(m => m.default),
		help: commandHelp.shareHelp,
	},
	{
		name: "secrets",
		load: () => import("./commands/secrets").then(m => m.default),
		help: commandHelp.secretsHelp,
	},
	{
		name: "session",
		load: () => import("./commands/session").then(m => m.default),
		help: commandHelp.sessionHelp,
	},
	{
		name: "setup",
		load: () => import("./commands/setup").then(m => m.default),
		help: commandHelp.setupHelp,
	},
	{
		name: "shell",
		load: () => import("./commands/shell").then(m => m.default),
		help: commandHelp.shellHelp,
	},
	{
		name: "yellow-welink",
		help: commandHelp.yellowWeLinkHelp,
		load: () => {
			const module: typeof YellowWeLink = require("./commands/yellow-welink");
			return Promise.resolve(module.default);
		},
	},
	// `cli.ts` runs these before the command framework (raw argv passthrough);
	// the entries list them in `omp --help` and the completions.
	{
		name: "zsh",
		load: () => import("./commands/native-shell").then(m => m.Zsh),
		help: commandHelp.nativeShellHelp("zsh"),
	},
	{
		name: "bash",
		load: () => import("./commands/native-shell").then(m => m.Bash),
		help: commandHelp.nativeShellHelp("bash"),
	},
	{
		name: "sh",
		load: () => import("./commands/native-shell").then(m => m.Sh),
		help: commandHelp.nativeShellHelp("sh"),
	},
	{
		name: "read",
		load: () => import("./commands/read").then(m => m.default),
		help: commandHelp.readHelp,
	},
	{
		name: "render",
		load: () => import("./commands/render").then(m => m.default),
		help: commandHelp.renderHelp,
	},
	{
		name: "render-system",
		load: () => import("./commands/render-system").then(m => m.default),
		help: commandHelp.renderSystemHelp,
	},
	{
		name: "skill",
		load: () => import("./commands/skill").then(m => m.default),
		aliases: ["skills"],
		help: commandHelp.skillHelp,
	},
	{
		name: "openwiki",
		load: () => import("./commands/openwiki").then(m => m.default),
		help: commandHelp.openwikiHelp,
	},
	{
		name: "superpowers",
		load: loadSuperpowersCommand,
		help: commandHelp.superpowersHelp,
	},
	{
		name: "spot",
		load: () => import("./commands/spot").then(m => m.default),
		aliases: ["spotlight"],
		help: commandHelp.spotHelp,
	},
	{
		name: "ssh",
		load: () => import("./commands/ssh").then(m => m.default),
		help: commandHelp.sshHelp,
	},
	{
		name: "stats",
		load: () => import("./commands/stats").then(m => m.default),
		help: commandHelp.statsHelp,
	},
	{
		name: "stream",
		load: () => import("./commands/stream").then(m => m.default),
		help: commandHelp.streamHelp,
	},
	{
		name: "update",
		load: () => import("./commands/update").then(m => m.default),
		help: commandHelp.updateHelp,
	},
	{
		name: "updatefree",
		load: () => import("./commands/updatefree").then(m => m.default),
		help: commandHelp.updatefreeHelp,
	},
	{
		name: "updateocg",
		load: () => import("./commands/updateocg").then(m => m.default),
		help: commandHelp.updateocgHelp,
	},
	{
		name: "usage",
		load: () => import("./commands/usage").then(m => m.default),
		help: commandHelp.usageHelp,
	},
	{
		name: "wrapped",
		load: () => import("./commands/wrapped").then(m => m.default),
		help: commandHelp.wrappedHelp,
	},
	{
		name: "tiny-models",
		load: () => import("./commands/tiny-models").then(m => m.default),
		help: commandHelp.tinyModelsHelp,
	},
	{
		name: "token",
		load: () => import("./commands/token").then(m => m.default),
		help: commandHelp.tokenHelp,
	},
	{
		name: "toks",
		load: () => import("./commands/toks").then(m => m.default),
		help: commandHelp.toksHelp,
	},
	{
		name: "ttsr",
		load: () => import("./commands/ttsr").then(m => m.default),
		help: commandHelp.ttsrHelp,
	},
	{
		name: "worktree",
		load: () => import("./commands/worktree").then(m => m.default),
		aliases: ["wt"],
		help: commandHelp.worktreeHelp,
	},
	{
		name: "search",
		load: () => import("./commands/web-search").then(m => m.default),
		aliases: ["q", "web-search"],
		help: commandHelp.searchHelp,
	},
];

const SUBCOMMAND_NAMES = new Set<string>();
for (const command of commands) {
	SUBCOMMAND_NAMES.add(command.name);
	if (command.aliases) {
		for (const alias of command.aliases) SUBCOMMAND_NAMES.add(alias);
	}
}

/** Commands that accept launch-global flags before their command token. */
export const LAUNCH_FLAG_COMMANDS: Readonly<Record<string, true>> = { launch: true, acp: true };

/** Whether a token names a registered top-level command or alias. */
export function isSubcommand(first: string | undefined): boolean {
	if (!first || first.startsWith("-") || first.startsWith("@")) return false;
	return SUBCOMMAND_NAMES.has(first);
}

// Documented-looking plugin/marketplace verbs that are NOT registered top-level
// commands. Without a guard `resolveCliArgv` rewrites e.g. `omp marketplace add
// xyz` to `omp launch marketplace add xyz`, silently forwarding the argv to the
// model as a prompt instead of managing plugins (#4845; same class as the
// `list`/`remove` leak fixed in #2935 and the `install` leak in #1496/#1498).
// The real commands live under `omp plugin <action>`; each entry maps a verb to
// a hint pointing there. See {@link reservedTopLevelWordMessage} for when a hint
// fires vs. when the argv still falls through to `launch`.
const RESERVED_TOP_LEVEL_WORDS: Record<string, string> = {
	extensions:
		'`omp extensions` is not a management command. Use `omp plugin list` / `omp plugin install`, or run `omp launch extensions` if you meant to send "extensions" as a prompt.',
	list: '`omp list` is not a top-level command. Use `omp plugin list` to list installed plugins, or run `omp launch list` if you meant to send "list" as a prompt.',
	remove:
		'`omp remove` is not a top-level command. Use `omp plugin uninstall <name>` to remove a plugin, or run `omp launch remove` if you meant to send "remove" as a prompt.',
	uninstall:
		'`omp uninstall` is not a top-level command. Use `omp plugin uninstall <name@marketplace>` to remove a plugin, or run `omp launch uninstall` if you meant to send "uninstall" as a prompt.',
	marketplace:
		'`omp marketplace` is not a top-level command. Use `omp plugin marketplace <add|remove|update|list>` to manage marketplaces, or run `omp launch marketplace` if you meant to send "marketplace" as a prompt.',
	discover:
		'`omp discover` is not a top-level command. Use `omp plugin discover [marketplace]` to browse available plugins, or run `omp launch discover` if you meant to send "discover" as a prompt.',
	upgrade:
		'`omp upgrade` is not a top-level command. Use `omp plugin upgrade [name]` to upgrade plugins, or run `omp launch upgrade` if you meant to send "upgrade" as a prompt.',
	enable:
		'`omp enable` is not a top-level command. Use `omp plugin enable <name@marketplace>` to enable a plugin, or run `omp launch enable` if you meant to send "enable" as a prompt.',
	disable:
		'`omp disable` is not a top-level command. Use `omp plugin disable <name@marketplace>` to disable a plugin, or run `omp launch disable` if you meant to send "disable" as a prompt.',
};

// Sub-actions that make `omp marketplace <sub>` unambiguously a management
// command even when multi-word (the reporter's `omp marketplace add xyz`,
// #4845). Mirrors the switch in `handleMarketplace` (cli/plugin-cli.ts).
const MARKETPLACE_SUBCOMMANDS: Record<string, true> = { add: true, remove: true, rm: true, update: true, list: true };

/**
 * Hint for a reserved plugin/marketplace verb used as a top-level command, or
 * `undefined` when the argv should fall through to `launch`.
 *
 * A bare verb (`omp marketplace`) always hints. A multi-word invocation only
 * hints when the arguments follow the documented plugin grammar — a marketplace
 * sub-action (`omp marketplace add …`) or a `name@marketplace` plugin id
 * (`omp uninstall foo@bar`) — so genuine prompts that merely begin with one of
 * these words (`omp list all my files`, `omp upgrade the deps`) still launch.
 *
 * Flags (`-…`) and `@file` arguments in the verb slot are never management
 * commands; those fall through to the default `launch` command.
 */
export function reservedTopLevelWordMessage(argv: readonly string[]): string | undefined {
	const first = argv[0];
	if (!first || first.startsWith("-") || first.startsWith("@")) return undefined;
	const hint = RESERVED_TOP_LEVEL_WORDS[first];
	if (!hint) return undefined;
	const second = argv[1];
	if (second === undefined) return hint;
	if (first === "marketplace" && MARKETPLACE_SUBCOMMANDS[second]) return hint;
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		if (!arg.startsWith("-") && arg.includes("@")) return hint;
	}
	return undefined;
}

export type ResolvedCliArgv = { argv: string[] } | { error: string };

export function isHelpOrVersion(arg: string | undefined): boolean {
	return arg === "--help" || arg === "-h" || arg === "--version" || arg === "-v" || arg === "help";
}

/**
 * Index of the first argv token that names a registered subcommand, skipping
 * leading global option flags (and any value they consume) with the same
 * contract as the launch parser ({@link flagConsumesValue}). Returns -1 when
 * scanning hits a non-subcommand positional, an end-of-options `--`, or the end
 * of argv first, or when a top-level meta action takes precedence.
 */
export function leadingSubcommandIndex(argv: readonly string[]): number {
	const first = argv[0];
	if (isHelpOrVersion(first) || first === "--license" || first === "--smoke-test") return -1;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--") return -1;
		// The bootstrap leaves this marker to keep the preceding option from
		// absorbing a token after a removed profile flag. It takes no value itself.
		if (arg === PROFILE_BOOTSTRAP_BOUNDARY_ARG) continue;
		if (!arg.startsWith("-")) return isSubcommand(arg) ? index : -1;
		if (flagConsumesValue(arg, argv[index + 1])) index += 1;
	}
	return -1;
}

/**
 * Top-level command the runner will dispatch for `argv`, decided by the same
 * scan as {@link resolveCliArgv}: a subcommand hidden behind leading global
 * option flags (`omp --cwd <dir> update`) resolves to that subcommand, and
 * everything the resolver would forward as a prompt resolves to `launch`.
 *
 * Startup policy (the relaxed runtime TLS default) must key off this, not
 * `argv[0]`, or a leading flag would make `update` look like an ordinary
 * launch before argv is hoisted.
 */
export function resolveTopLevelCommand(argv: readonly string[]): string {
	const index = leadingSubcommandIndex(argv);
	return index >= 0 ? argv[index] : "launch";
}

/** Whether `arg` names a flag from the launch surface (bare or `--flag=value`). */
function isLaunchGlobalFlag(arg: string): boolean {
	if (arg === PROFILE_BOOTSTRAP_BOUNDARY_ARG) return true;
	const eq = arg.indexOf("=");
	const name = arg.startsWith("--") && eq !== -1 ? arg.slice(0, eq) : arg;
	return (
		STRING_VALUE_FLAGS.has(name) ||
		OPTIONAL_VALUE_FLAGS.has(name) ||
		VALUELESS_FLAGS.has(name) ||
		EXTENSION_SHADOWABLE_STRING_FLAGS.has(name)
	);
}

/** Non-launch subcommands that accept `--config` overlays, so a leading `--config` is forwarded (#17092). */
const CONFIG_OVERLAY_COMMANDS: ReadonlySet<string> = new Set(["config", "models"]);

/**
 * Drop recognized launch-global flags (and any value they consume) from the
 * leading segment before a hoisted non-launch subcommand. `--cwd` and friends
 * belong to the launch surface and mean nothing to a subcommand like `update`,
 * whose strict parser would otherwise reject them with a cryptic
 * `node:util.parseArgs` error (#8891). Tokens the launch tables don't recognize
 * are kept, so a subcommand's own leading flags still reach it.
 * Superpowers uses `captureCwd` to apply a stripped `--cwd` to its script.
 */
function stripLaunchGlobalFlags(sub: string, leading: readonly string[], captureCwd?: (cwd: string) => void): string[] {
	const keepsConfig = CONFIG_OVERLAY_COMMANDS.has(sub);
	const kept: string[] = [];
	for (let index = 0; index < leading.length; index += 1) {
		const arg = leading[index];
		if (keepsConfig && (arg === "--config" || arg.startsWith("--config="))) {
			kept.push(arg);
			if (arg === "--config" && index + 1 < leading.length) kept.push(leading[++index]);
			continue;
		}
		if (isLaunchGlobalFlag(arg)) {
			const next = leading[index + 1];
			if (flagConsumesValue(arg, next)) {
				if (arg === "--cwd") captureCwd?.(next);
				index += 1;
			} else if (captureCwd && arg.startsWith("--cwd=")) {
				captureCwd(arg.slice("--cwd=".length));
			}
			continue;
		}
		kept.push(arg);
	}
	return kept;
}

interface SuperpowersInvocation {
	/** Arguments owned by the child CLI, in their original order. */
	readonly args: string[];
	/** Absolute cwd from the leading `--cwd` (last one wins), if any. */
	readonly cwd: string | undefined;
}

/**
 * Resolve Superpowers behind leading launch-global flags (`omp --cwd <dir>
 * superpowers ...`). It owns every argument after its name, including `--help`,
 * so only the leading segment is classified: `--cwd` becomes the child cwd
 * (resolved against the invocation directory). Other recognized launch-global
 * flags are dropped; unknown leading tokens are kept ahead of the raw suffix,
 * just as {@link resolveCliArgv} does for a hoisted subcommand.
 *
 * Returns `undefined` for top-level meta actions and anything that is not a
 * direct Superpowers command, leaving prompt/command routing to the resolver.
 */
export function resolveSuperpowersInvocation(
	argv: readonly string[],
	invocationCwd?: string,
): SuperpowersInvocation | undefined {
	const commandIndex = leadingSubcommandIndex(argv);
	if (commandIndex < 0 || argv[commandIndex] !== "superpowers") return undefined;

	let cwd: string | undefined;
	const forwarded = stripLaunchGlobalFlags("superpowers", argv.slice(0, commandIndex), value => {
		cwd = value;
	});
	return {
		args: [...forwarded, ...argv.slice(commandIndex + 1)],
		cwd: cwd === undefined ? undefined : path.resolve(invocationCwd ?? getAccessibleCwd(), cwd),
	};
}

/**
 * Decide what the CLI runner should do with raw argv: reject bare reserved
 * management words, pass help/version through untouched, route a recognized
 * subcommand (even behind leading global flags like `--approval-mode=yolo`) to
 * that command, and forward everything else to `launch` (#2970). Leading
 * launch-global flags are forwarded to launch-shaped commands but stripped for
 * other subcommands that cannot parse them (#8891).
 */
export function resolveCliArgv(argv: string[]): ResolvedCliArgv {
	const first = argv[0];
	const reservedMessage = reservedTopLevelWordMessage(argv);
	if (reservedMessage) return { error: reservedMessage };
	if (isHelpOrVersion(first)) return { argv };
	// A subcommand can hide behind leading global option flags
	// (`omp --approval-mode=yolo acp`). `run` dispatches strictly on argv[0], so
	// hoist the subcommand to the front. Launch-shaped commands share the launch
	// flag surface, so their leading flags are forwarded and applied; every other
	// subcommand parses only its own flags, so launch-global flags placed before
	// it (`omp --cwd <dir> update`) are stripped rather than forwarded into a
	// crash (#8891). Genuine launch prompts (no trailing subcommand) are untouched.
	const subIndex = leadingSubcommandIndex(argv);
	if (subIndex === 0) return { argv };
	if (subIndex >= 0) {
		const sub = argv[subIndex];
		const leading = argv.slice(0, subIndex);
		const trailing = argv.slice(subIndex + 1);
		const forwardedLeading = LAUNCH_FLAG_COMMANDS[sub] === true ? leading : stripLaunchGlobalFlags(sub, leading);
		return { argv: [sub, ...forwardedLeading, ...trailing] };
	}
	return { argv: ["launch", ...argv] };
}
