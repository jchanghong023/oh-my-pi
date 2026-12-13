import { flattenRichText, type RichText } from "@oh-my-pi/pi-wire";
import type { AutocompleteItem, SlashCommand } from "../autocomplete/autocomplete";
import { COLLAB_GUEST_ALLOWED_COMMANDS } from "../collab/guest";
import { reportTextView } from "../modes/controllers/command-views";
import type { InteractiveModeContext, SubmittedUserInput } from "../modes/types";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { runTermDraw } from "../termdraw/command";
import { collab2Commands } from "./builtin-collab2";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "./builtin-collaboration";
import { BUILTIN_COMMIT_SLASH_COMMANDS } from "./builtin-commit";
import {
	buildArgumentCompletions,
	buildCompactArgumentCompletions,
	buildCompactInlineHint,
	buildDirectoryArgumentCompletions,
	buildEffortArgumentCompletions,
	buildEffortInlineHint,
	buildLocalFileArgumentCompletions,
	buildMcpArgumentCompletions,
	buildModelRoleCompletions,
	buildStaticInlineHint,
	buildSubcommandInlineHint,
} from "./builtin-completions";
import { BUILTIN_CONTROL_SLASH_COMMANDS } from "./builtin-control";
import { BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS } from "./builtin-developer-test";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "./builtin-lifecycle";
import { magicKeywordCommands } from "./builtin-magic-keywords";
import { BUILTIN_MARKETPLACE_SLASH_COMMANDS, reloadTuiPluginState } from "./builtin-marketplace";
import { BUILTIN_MODE_SLASH_COMMANDS } from "./builtin-modes";
import { personalCommands } from "./builtin-personal";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "./builtin-session";
import { sketchCommands } from "./builtin-sketch";
import { BUILTIN_SKILLS_SLASH_COMMANDS } from "./builtin-skills";
import { clearSubmittedText, restoreDetachedDraft } from "./helpers/draft";
import { parseSlashCommand } from "./helpers/parse";
import { resolveSubagentCommand } from "./subagent-commands";
import type {
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
	TuiSubmissionOrigin,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime;

export interface TuiBuiltinSlashCommand
	extends BuiltinSlashCommand, Pick<SlashCommand, "runInline" | "getInlineArgumentCompletions"> {
	getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	getInlineHint?: (argumentText: string) => string | null;
	getAutocompleteDescription?: () => string | undefined;
}

const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = [
	...BUILTIN_MODE_SLASH_COMMANDS,
	...sketchCommands,
	...BUILTIN_COLLABORATION_SLASH_COMMANDS,
	...collab2Commands,
	...BUILTIN_SESSION_SLASH_COMMANDS,
	...BUILTIN_COMMIT_SLASH_COMMANDS,
	...BUILTIN_LIFECYCLE_SLASH_COMMANDS,
	...BUILTIN_MARKETPLACE_SLASH_COMMANDS,
	...BUILTIN_SKILLS_SLASH_COMMANDS,
	...BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS,
	...magicKeywordCommands,
	...personalCommands,
	...BUILTIN_CONTROL_SLASH_COMMANDS,
];

// Session-local terminal fallback, never a reserved name or a cross-mode command.
const TERMDRAW_COMMAND_NAME = "termdraw";
const TERMDRAW_INVOCATION = `/${TERMDRAW_COMMAND_NAME}`;
const TERMDRAW_PARSED: ParsedSlashCommand = { name: TERMDRAW_COMMAND_NAME, args: "", text: TERMDRAW_INVOCATION };
const TERMDRAW_COMMAND: SlashCommandSpec = {
	name: TERMDRAW_COMMAND_NAME,
	description: "Draw an ASCII diagram and insert it into the draft",
	allowArgs: false,
	inline: true,
	handleTui: (command, runtime) => {
		const completion = runTermDraw(command, runtime);
		runtime.onAdmitted?.();
		return completion;
	},
};

function hasTermDrawExtension(ctx: InteractiveModeContext): boolean {
	return ctx.session.extensionRunner?.getCommand(TERMDRAW_COMMAND_NAME) !== undefined;
}

function matchesDrawingInvocation(
	invocation: string,
	text: string,
	richText?: NonNullable<TuiSlashCommandRuntime["input"]>["richText"],
): boolean {
	if (!text.startsWith(invocation)) return false;
	if (text.trimEnd() === invocation) return true;
	if (!richText) return false;
	// The submission serializer represents draft images/videos as wire tags, not slash args.
	let plain = "";
	for (const part of richText) {
		if (typeof part === "string") plain += part;
		else if (part.type !== "image" && part.type !== "video") return false;
	}
	return plain.trim() === invocation;
}

function isTermDrawInvocation(
	text: string,
	richText?: NonNullable<TuiSlashCommandRuntime["input"]>["richText"],
): boolean {
	return matchesDrawingInvocation(TERMDRAW_INVOCATION, text, richText);
}

export function isSketchInvocation(
	text: string,
	richText?: NonNullable<TuiSlashCommandRuntime["input"]>["richText"],
): boolean {
	if (!text.startsWith("/sketch")) return false;
	const parsed = parseSlashCommand(text);
	return (parsed?.name === "sketch" && !parsed.args) || matchesDrawingInvocation("/sketch", text, richText);
}

function terminalCommandAvailable(ctx: InteractiveModeContext): boolean {
	return (!ctx.focusedAgentId || ctx.approvalOwnsComposer === true) && !ctx.shell.native();
}

/** A suspended submission must not open or restore a canvas draft in another composer. */
export function isStaleTerminalSlashCommand(
	ctx: InteractiveModeContext,
	origin: TuiSubmissionOrigin,
	text: string,
	richText?: NonNullable<TuiSlashCommandRuntime["input"]>["richText"],
	otherDraft?: Pick<SubmittedUserInput, "text" | "richText">,
): boolean {
	const stale =
		origin.dialogSignal.aborted ||
		ctx.session !== origin.session ||
		ctx.focusedAgentId !== origin.focusedAgentId ||
		ctx.session.isSessionTransitioning ||
		ctx.session.sessionTransitionGeneration !== origin.generation ||
		ctx.sessionManager.getSessionId() !== origin.position.sessionId;
	return (
		stale &&
		(isSketchInvocation(text, richText) ||
			isTermDrawInvocation(text, richText) ||
			(otherDraft !== undefined &&
				(isSketchInvocation(otherDraft.text, otherDraft.richText) ||
					isTermDrawInvocation(otherDraft.text, otherDraft.richText))))
	);
}

/** A queued canvas invocation is a message; keep the queue shorthand when restoring it. */
export function keepsQueuedSlashPrefix(text: string, richText?: RichText): boolean {
	if (!text.startsWith("/sketch") && !text.startsWith(TERMDRAW_INVOCATION)) return false;
	const parts = richText === undefined ? undefined : flattenRichText(richText);
	return isSketchInvocation(text, parts) || isTermDrawInvocation(text, parts);
}

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const command of BUILTIN_SLASH_COMMAND_REGISTRY) {
	BUILTIN_SLASH_COMMAND_LOOKUP.set(command.name, command);
	for (const alias of command.aliases ?? []) {
		BUILTIN_SLASH_COMMAND_LOOKUP.set(alias, command);
	}
}

export const BUILTIN_SLASH_COMMAND_RESERVED_NAMES: ReadonlySet<string> = new Set(BUILTIN_SLASH_COMMAND_LOOKUP.keys());

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		aliases: command.aliases,
		allowArgs: command.allowArgs === true,
		modelArgument: command.modelArgument,
		// Getter: some descriptions name keys, formatted at read time (theme/preset may change).
		get description() {
			return command.description;
		},
		icon: command.icon,
		subcommands: command.subcommands,
		subcommandOptional: command.subcommandOptional,
		inlineHint: command.inlineHint,
		getTuiAutocompleteDescription: command.getTuiAutocompleteDescription,
	}),
);

function materializeTuiBuiltinSlashCommand(
	cmd: BuiltinSlashCommand,
	runtime?: TuiSlashCommandRuntime,
): TuiBuiltinSlashCommand {
	const materialized: TuiBuiltinSlashCommand = { ...cmd };
	const { subcommands, inlineHint } = cmd;
	// `/mcp`, `/effort`, and `/compact` narrow their declarative lists to live
	// session state so the dropdown never offers a value the session cannot use.
	if (subcommands && runtime && cmd.name === "mcp") {
		materialized.getArgumentCompletions = buildMcpArgumentCompletions(subcommands, runtime.ctx);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands);
	} else if (subcommands && runtime && cmd.name === "effort") {
		materialized.getArgumentCompletions = buildEffortArgumentCompletions(() => runtime.ctx.viewSession);
		materialized.getInlineHint = buildEffortInlineHint(runtime);
	} else if (subcommands && runtime && cmd.name === "compact") {
		materialized.getArgumentCompletions = buildCompactArgumentCompletions(subcommands, runtime);
		materialized.getInlineHint = buildCompactInlineHint(subcommands, runtime);
	} else if (subcommands) {
		const options = { optional: cmd.subcommandOptional };
		materialized.getArgumentCompletions = buildArgumentCompletions(subcommands, options);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands, options);
	} else {
		const complete =
			cmd.name === "move"
				? buildDirectoryArgumentCompletions()
				: runtime && cmd.name === "local"
					? buildLocalFileArgumentCompletions(runtime)
					: runtime && cmd.modelArgument
						? buildModelRoleCompletions(runtime.ctx.settings)
						: undefined;
		if (complete) materialized.getArgumentCompletions = complete;
		if (inlineHint) materialized.getInlineHint = buildStaticInlineHint(inlineHint);
	}
	if (runtime && cmd.getTuiAutocompleteDescription) {
		materialized.getAutocompleteDescription = () => cmd.getTuiAutocompleteDescription?.(runtime);
	}
	return materialized;
}

/** Builtin slash commands with completion functions derived from their declarative definitions. */
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<TuiBuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_DEFS.map(cmd =>
	materializeTuiBuiltinSlashCommand(cmd),
);

/** Both the picker and dispatch draw from these exact, finite choices. */
function inlineArgumentCompleter(command: SlashCommandSpec, runtime: TuiSlashCommandRuntime) {
	if (command.inlineArgumentCompleter) return command.inlineArgumentCompleter(runtime);
	const reviewed = command.subcommands?.filter(sub => sub.inline);
	return reviewed?.length ? buildArgumentCompletions(reviewed) : undefined;
}

export function buildTuiBuiltinSlashCommands(
	runtime: TuiSlashCommandRuntime,
	runInline?: (name: string, argument?: string) => void,
): ReadonlyArray<TuiBuiltinSlashCommand> {
	return BUILTIN_SLASH_COMMAND_DEFS.map(cmd => {
		const item = materializeTuiBuiltinSlashCommand(cmd, runtime);
		const spec = BUILTIN_SLASH_COMMAND_LOOKUP.get(cmd.name)!;
		if (runInline && spec.inline) {
			item.runInline = () => runInline(cmd.name);
			const complete = inlineArgumentCompleter(spec, runtime);
			if (complete) {
				item.getInlineArgumentCompletions = prefix => {
					const { ctx } = runtime;
					if (ctx.collabGuest && !COLLAB_GUEST_ALLOWED_COMMANDS[cmd.name]) return null;
					const choices = complete(prefix);
					if (!choices) return null;
					const focused = ctx.focusedAgentId && !ctx.approvalOwnsComposer;
					const rows: AutocompleteItem[] = [];
					for (const choice of choices) {
						const argument = choice.value.trimEnd();
						if (focused && !resolveSubagentCommand(cmd.name, argument)) continue;
						rows.push({
							value: argument,
							label: choice.label,
							description: choice.description,
							inlineAction: { accept: "pick", run: () => runInline(cmd.name, argument) },
						});
					}
					return rows.length ? rows : null;
				};
			}
		}
		return item;
	});
}

/** Add the terminal fallback row without replacing the ordinary command's argument path. */
export function addTuiTerminalSlashCommand(
	ctx: InteractiveModeContext,
	commands: SlashCommand[],
	runInline: (name: string) => void,
	icon: Pick<SlashCommand, "icon" | "iconName">,
): void {
	if (ctx.shell.native()) return;
	const plugin = hasTermDrawExtension(ctx);
	const fallback = !plugin && terminalCommandAvailable(ctx);
	if (!plugin && !fallback) return;
	const first = commands.findIndex(command => command.name === TERMDRAW_COMMAND_NAME);
	if (fallback) {
		const ordinary = commands[first];
		const command: SlashCommand = {
			name: TERMDRAW_COMMAND_NAME,
			description: TERMDRAW_COMMAND.description,
			...icon,
			allowArgs: ordinary !== undefined,
			getArgumentCompletions: ordinary?.getArgumentCompletions,
			getInlineHint: ordinary?.getInlineHint,
			runInline: () => runInline(TERMDRAW_COMMAND_NAME),
			inlineAtDraftStart: true,
		};
		if (first < 0) commands.push(command);
		else commands[first] = command;
	}
	if (first >= 0) {
		for (let i = commands.length - 1; i > first; i--) {
			if (commands[i]?.name === TERMDRAW_COMMAND_NAME) commands.splice(i, 1);
		}
	}
}

/**
 * Unified registry exposed for cross-mode tooling. Each spec carries at least
 * one of `handle` / `handleTui`. The TUI dispatcher prefers `handleTui`; the
 * ACP dispatcher requires `handle` and skips TUI-only entries.
 */
export const BUILTIN_SLASH_COMMANDS_INTERNAL: ReadonlyArray<SlashCommandSpec> = BUILTIN_SLASH_COMMAND_REGISTRY;

/**
 * Execute a builtin slash command in the interactive TUI.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command
 * consumed the input entirely. Returns a `string` when the command was handled
 * but remaining text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
	target: "main" | "focused" = "main",
): Promise<string | boolean> {
	if (target === "main") {
		if (isTermDrawInvocation(text, runtime.input?.richText) && !runtime.ctx.shell.native()) {
			return dispatchTerminalSlashCommand(text, runtime);
		}
		if (isSketchInvocation(text, runtime.input?.richText)) {
			// Direct sketch submissions run immediately; a queued one is literal message text.
			if (runtime.replay) return false;
			return dispatchBuiltinSlashCommand({ name: "sketch", args: "", text }, runtime, target);
		}
	}
	const parsed = parseSlashCommand(text);
	return parsed ? dispatchBuiltinSlashCommand(parsed, runtime, target) : false;
}

/** Dispatch a picked command without interpreting an editor string as an invocation. */
export function executeInlineBuiltinSlashCommand(
	name: string,
	args: string,
	ctx: InteractiveModeContext,
	target: "main" | "focused",
): Promise<string | boolean> {
	if (name === TERMDRAW_COMMAND_NAME && !args && target === "main" && !ctx.shell.native()) {
		return dispatchTerminalSlashCommand(TERMDRAW_INVOCATION, { ctx, inline: true });
	}
	return dispatchBuiltinSlashCommand(
		{ name, args, text: args ? `/${name} ${args}` : `/${name}` },
		{ ctx, inline: true },
		target,
	);
}

async function dispatchTerminalSlashCommand(text: string, runtime: BuiltinSlashCommandRuntime): Promise<boolean> {
	const { ctx, input } = runtime;
	const { session, dialogSignal } = ctx;
	if (runtime.replay) {
		// Replay never opens a canvas. Let a deferred extension claim its normal
		// command before the queue decides whether this is a local command or a prompt.
		if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
		return false;
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const generation = session.sessionTransitionGeneration;
	const isCurrent = () =>
		!dialogSignal.aborted &&
		ctx.session === session &&
		ctx.sessionManager.getSessionId() === sessionId &&
		session.sessionTransitionGeneration === generation &&
		terminalCommandAvailable(ctx);
	try {
		if (session.hasPendingDeferredExtensions) await session.loadDeferredExtensions();
		if (!isCurrent()) return true;
		if (hasTermDrawExtension(ctx)) {
			if (!runtime.inline || ctx.collabGuest) return false;
			// A stale inline pick can outlive plugin registration. Run the plugin
			// without submitting the surrounding draft.
			await session.prompt(text, { isStillCurrent: () => isCurrent() && hasTermDrawExtension(ctx) });
			return true;
		}
		await dispatchBuiltinSlashCommand(
			TERMDRAW_PARSED,
			runtime.inline || runtime.draftDetached ? runtime : { ...runtime, draftDetached: true },
			"main",
			TERMDRAW_COMMAND,
		);
		return true;
	} catch (error) {
		if (runtime.inline) throw error;
		if (isCurrent()) restoreDetachedDraft(ctx.composer, input?.richText ?? text, input?.images, input?.imageLinks);
		ctx.showError(error instanceof Error ? error.message : String(error));
		return true;
	}
}

async function dispatchBuiltinSlashCommand(
	parsed: ParsedSlashCommand,
	runtime: BuiltinSlashCommandRuntime,
	target: "main" | "focused",
	command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name),
): Promise<string | boolean> {
	if (!command) return false;
	// Direct goal-queue submissions never enter a message queue; a replayed
	// invocation is literal message text (for example, the body of `/queue`).
	if (runtime.replay && command.name === "goal-queue") return false;
	if (parsed.args.length > 0 && !command.allowArgs) return false;
	if (runtime.inline) {
		if (!command.inline || command.name !== parsed.name) return false;
		if (parsed.args) {
			const choices = inlineArgumentCompleter(command, runtime)?.(parsed.args);
			if (!choices?.some(choice => choice.value.trimEnd() === parsed.args)) return false;
		}
	}
	const focused = target === "focused" ? resolveSubagentCommand(command.name, parsed.args) : undefined;
	if (target === "focused" && !focused) return false;
	// Collab guests run a read-mostly replica: session-mutating builtins are
	// host-only; the allowlist covers purely local/read-only commands.
	if (runtime.ctx.collabGuest && !COLLAB_GUEST_ALLOWED_COMMANDS[command.name]) {
		runtime.ctx.showStatus(`/${command.name} is host-only during a collab session`);
		// A detached draft already left the editor: give it back, images included.
		if (runtime.draftDetached) {
			restoreDetachedDraft(
				runtime.ctx.composer,
				runtime.input?.richText ?? parsed.text,
				runtime.input?.images,
				runtime.input?.imageLinks,
			);
		} else {
			clearSubmittedText(runtime);
		}
		return true;
	}
	if (focused && !focused.tui) {
		const { ctx } = runtime;
		const session = ctx.viewSession;
		if (!command.handle || !isLocalAgentSession(session)) return false;
		const { sessionManager, settings } = session;
		const facts = { session, sessionManager, settings, cwd: sessionManager.getCwd() };
		return promptOrConsumed(await command.handle(parsed, buildTuiSlashCommandRuntime(ctx, facts, command, true)));
	}
	if (command.handleTui) return promptOrConsumed(await command.handleTui(parsed, runtime));
	if (command.handle) {
		// No TUI-specific override: adapt the text-mode `handle`, routing output
		// through `ctx.showStatus` and clearing the editor after the call.
		const ctx = runtime.ctx;
		const result = await command.handle(
			parsed,
			buildTuiSlashCommandRuntime(
				ctx,
				{
					session: ctx.session,
					sessionManager: ctx.sessionManager,
					settings: ctx.settings,
					cwd: ctx.sessionManager.getCwd(),
				},
				command,
			),
		);
		clearSubmittedText(runtime);
		return promptOrConsumed(result);
	}
	return false;
}

/**
 * Adapt a builtin's text-mode `handle` to the interactive TUI: output goes to a
 * status line (a titled report panel for multi-line text when `multilineReport`
 * is set, or via `runtime.report`) and the runtime resolves the session facts
 * from `facts`. `command` titles the report panel.
 */
function buildTuiSlashCommandRuntime(
	ctx: InteractiveModeContext,
	facts: Pick<SlashCommandRuntime, "session" | "sessionManager" | "settings" | "cwd">,
	command: SlashCommandSpec,
	multilineReport = false,
): SlashCommandRuntime {
	const showReport = (title: string, text: string) => {
		ctx.showCommandReport({ title, body: () => reportTextView(text.trim()) });
	};
	return {
		...facts,
		output: (text, ...status) => {
			if (multilineReport && text.includes("\n")) showReport(command.description, text);
			else ctx.showStatus(text, ...status);
		},
		warn: text => ctx.showWarning(text),
		report: (title: string, text: string) => showReport(title, text),
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: () => reloadTuiPluginState(ctx),
		notifySessionPinChanged: (sessionId: string, pinned: boolean) => ctx.applySessionPin(sessionId, pinned),
	};
}

function promptOrConsumed(result: SlashCommandResult | void): string | true {
	return result && "prompt" in result ? result.prompt : true;
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

/** Include a session-local fallback without reserving its name in other modes. */
export function lookupTuiBuiltinSlashCommand(ctx: InteractiveModeContext, name: string): SlashCommandSpec | undefined {
	return (
		lookupBuiltinSlashCommand(name) ??
		(name === TERMDRAW_COMMAND_NAME && terminalCommandAvailable(ctx) && !hasTermDrawExtension(ctx)
			? TERMDRAW_COMMAND
			: undefined)
	);
}

/** Canvas actions take their draft now; the terminal fallback yields to a registered plugin. */
export function runsTuiBuiltinBeforeQueuedFollowUp(
	ctx: InteractiveModeContext,
	text: string,
	richText?: NonNullable<TuiSlashCommandRuntime["input"]>["richText"],
): boolean {
	return (
		isSketchInvocation(text, richText) ||
		(isTermDrawInvocation(text, richText) && terminalCommandAvailable(ctx) && !hasTermDrawExtension(ctx))
	);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };
