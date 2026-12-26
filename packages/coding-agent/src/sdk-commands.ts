import { getSkillSlashCommandName, parseSkillInvocation } from "./extensibility/skills";
import type { MCPManager } from "./mcp";
import { reconnectMcpManagerServer } from "./mcp/oauth-reauth";
import { ownedSessionMcpManagers } from "./mcp/session-ownership";
import { createSkillPromptMessage } from "./modes/skill-command";
import type { AgentSession } from "./session/agent-session";
import type { PromptOptions } from "./session/agent-session-types";
import { executeTextBuiltinSlashCommand } from "./slash-commands/acp-builtins";
import {
	buildArgumentCompletions,
	buildEffortArgumentCompletions,
	buildMcpArgumentCompletions,
	buildModelRoleCompletions,
} from "./slash-commands/builtin-completions";
import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "./slash-commands/builtin-registry";
import {
	getMcpConfiguredServers,
	getSdkMcpDisableServerNames,
	isTuiOnlyMcpSubcommand,
} from "./slash-commands/helpers/mcp";
import { parseSlashCommand } from "./slash-commands/helpers/parse";
import type { SlashCommandSpec, SubcommandDef } from "./slash-commands/types";
import { createSdkTeamController, type SdkTeamExitConfirmation } from "./work-modes/sdk-team";

export interface SessionCommand {
	name: string;
	source: "builtin" | "skill";
	description?: string;
	aliases?: readonly string[];
	argumentHint?: string;
	subcommands?: readonly SubcommandDef[];
}

export interface SessionCommandCompletion {
	/** Full replacement text for the command line. */
	value: string;
	label: string;
	description?: string;
	hint?: string;
}

export interface SessionCommandResult {
	agentInvoked: boolean;
	output: string[];
	failed?: boolean;
}

export interface SessionCommandsOptions {
	/** Omit to decline exit while Team has active work. */
	confirmTeamExit?: SdkTeamExitConfirmation;
	/** Pass the session's manager to use it for reauthorization. */
	mcpManager?: MCPManager;
}

export interface SessionCommands {
	getAvailableCommands(): SessionCommand[];
	complete(input: string): Promise<SessionCommandCompletion[]>;
	submit(text: string, options?: PromptOptions): Promise<SessionCommandResult>;
}

/** Relocation handlers bind cwd for the entire process, not the SDK's session. */
function acceptsBuiltin(command: SlashCommandSpec): boolean {
	if (command.name === "team") return true;
	return command.handle !== undefined && command.name !== "move" && command.name !== "wt";
}

/** Attach one command surface to a top-level SDK session; plain session.prompt() is unchanged. */
export async function createSessionCommands(
	session: AgentSession,
	options: SessionCommandsOptions = {},
): Promise<SessionCommands> {
	const team = await createSdkTeamController(session, options.confirmTeamExit, promptUser);
	const mcpManager = options.mcpManager;
	const ownedMcpManager = ownedSessionMcpManagers.get(session);
	const sdkMcpManager = mcpManager && mcpManager !== ownedMcpManager ? null : (ownedMcpManager ?? null);
	const getCwd = () => session.sessionManager.getCwd();
	const completeEffort = buildEffortArgumentCompletions(() => session);
	const completeModelRole = buildModelRoleCompletions(session.settings);
	const skillsEnabled = () => session.skillsSettings?.enableSkillCommands === true;

	function getMcpCompletionServerNames(subcommand: string): Promise<string[]> | undefined {
		if (subcommand !== "disable" && subcommand !== "test") return undefined;
		const runtime = { cwd: getCwd(), settings: session.settings, sdkMcpManager };
		return subcommand === "disable"
			? getSdkMcpDisableServerNames(runtime)
			: getMcpConfiguredServers(runtime).then(entries => entries.map(({ name }) => name));
	}

	function availableSubcommands(command: SlashCommandSpec): SubcommandDef[] | undefined {
		return command.name === "mcp"
			? command.subcommands?.filter(
					({ name }) => !isTuiOnlyMcpSubcommand(name) && (name !== "reload" || session.canReloadMCPServers),
				)
			: command.subcommands;
	}

	function getAvailableCommands(): SessionCommand[] {
		const commands: SessionCommand[] = [];
		for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL) {
			if (!acceptsBuiltin(command) || command.hostFeature || (command.name === "team" && !team.isAvailable()))
				continue;
			commands.push({
				name: command.name,
				source: "builtin",
				description: command.acpDescription ?? command.description,
				aliases: command.aliases,
				argumentHint: command.acpInputHint ?? command.inlineHint,
				subcommands: availableSubcommands(command),
			});
		}
		if (skillsEnabled()) {
			for (const skill of session.skills) {
				commands.push({ name: getSkillSlashCommandName(skill), source: "skill", description: skill.description });
			}
		}
		return commands;
	}

	async function complete(input: string): Promise<SessionCommandCompletion[]> {
		if (!input.startsWith("/")) return [];
		const sessionId = session.sessionId;
		const body = input.slice(1);
		const separator = body.search(body.startsWith("skill:") ? /\s/ : /[:\s]/);
		if (separator === -1) {
			const prefix = body.toLowerCase();
			const matches: SessionCommandCompletion[] = [];
			for (const { name, aliases, description, argumentHint } of getAvailableCommands()) {
				if (name.toLowerCase().startsWith(prefix)) {
					matches.push({ value: `/${name} `, label: name, description, hint: argumentHint });
					continue;
				}
				const alias = aliases?.find(candidate => candidate.toLowerCase().startsWith(prefix));
				if (alias)
					matches.push({
						value: `/${alias}${alias.endsWith(":") ? "" : " "}`,
						label: alias,
						description,
						hint: argumentHint,
					});
			}
			return matches;
		}
		const command = lookupBuiltinSlashCommand(body.slice(0, separator));
		if (
			!command ||
			!acceptsBuiltin(command) ||
			command.hostFeature ||
			(command.name === "team" && !team.isAvailable())
		)
			return [];
		const args = body.slice(separator + 1).trimStart();
		const subcommands = availableSubcommands(command);
		const matches =
			command.name === "effort"
				? completeEffort(args)
				: command.name === "mcp" && subcommands
					? await buildMcpArgumentCompletions(
							subcommands,
							{ mcpManager },
							getCwd,
							getMcpCompletionServerNames,
						)(args)
					: subcommands
						? buildArgumentCompletions(subcommands, { optional: command.subcommandOptional })(args)
						: command.modelArgument
							? completeModelRole(args)
							: null;
		if (!matches || sessionId !== session.sessionId || session.isDisposed) return [];
		const prefix = input.slice(0, separator + 2);
		return matches.map(({ value, label, description, hint }) => ({
			value: prefix + value,
			label,
			description,
			hint,
		}));
	}

	async function promptUser(text: string, promptOptions?: PromptOptions): Promise<boolean> {
		if (skillsEnabled() && text.includes("/skill:")) {
			const invocation = parseSkillInvocation(text, promptOptions?.richText ?? [text]);
			const skill = invocation && session.skills.find(candidate => candidate.name === invocation.name);
			if (invocation && skill) {
				const sessionId = session.sessionId;
				const isStillCurrent = () =>
					sessionId === session.sessionId && !session.isDisposed && promptOptions?.isStillCurrent?.() !== false;
				const built = await session.buildUserSkillPrompt(skill, invocation);
				if (!isStillCurrent()) return false;
				return await session.promptCustomMessage(createSkillPromptMessage(built, promptOptions?.images), {
					...promptOptions,
					isStillCurrent,
					streamingBehavior: promptOptions?.streamingBehavior ?? "steer",
					queueChipText: built.details.prompt,
				});
			}
		}
		return await session.prompt(text, promptOptions);
	}

	async function submit(text: string, promptOptions?: PromptOptions): Promise<SessionCommandResult> {
		const output: string[] = [];
		if (session.isDisposed || promptOptions?.isStillCurrent?.() === false) return { agentInvoked: false, output };
		if (
			promptOptions?.runCommands === false ||
			promptOptions?.expandPromptTemplates === false ||
			promptOptions?.synthetic ||
			promptOptions?.attribution === "agent"
		) {
			return { agentInvoked: await session.prompt(text, promptOptions), output };
		}
		const parsed = parseSlashCommand(text);
		const command = parsed && lookupBuiltinSlashCommand(parsed.name);
		if (parsed && command && acceptsBuiltin(command)) {
			const report = (message: string) => {
				output.push(message);
			};
			if (command.name === "team") {
				if (!team.isAvailable()) {
					report(
						parsed.args
							? `/team is unavailable in this session. Input was not submitted:\n${text}`
							: "/team is unavailable in this session.",
					);
					return { agentInvoked: false, output, failed: true };
				}
				return { agentInvoked: await team.toggle(parsed.args, promptOptions, report), output };
			}
			const sessionId = session.sessionId;
			const result = await executeTextBuiltinSlashCommand(command, parsed, {
				session,
				sessionManager: session.sessionManager,
				settings: session.settings,
				cwd: getCwd(),
				output: report,
				refreshCommands: () => {},
				reloadMcpServers: session.canReloadMCPServers ? () => session.reloadMCPServers() : null,
				sdkMcpManager,
				reloadPlugins: restartExtensions => session.reloadSources(restartExtensions),
				mcpManager,
				reconnectMcpServer: mcpManager
					? async (name, selected) => {
							const state = await reconnectMcpManagerServer(mcpManager, name, selected);
							if (state) await session.refreshMCPTools(mcpManager.getTools());
							return state;
						}
					: undefined,
				keepTurnOpenUntilIdle: () => session.waitForIdle(),
			});
			if (result && "consumed" in result) {
				return { agentInvoked: result.agentInvoked === true, output, ...(result.failed && { failed: true }) };
			}
			if (result && "prompt" in result) {
				if (sessionId !== session.sessionId || session.isDisposed) return { agentInvoked: false, output };
				return { agentInvoked: await promptUser(result.prompt, { ...promptOptions, richText: undefined }), output };
			}
		}
		return { agentInvoked: await promptUser(text, promptOptions), output };
	}

	return { getAvailableCommands, complete, submit };
}
