import { errorMessage, getMCPConfigPath, logger } from "@oh-my-pi/pi-utils";
import { connectToServer, disconnectServer, listPrompts, listResources, listTools } from "../../mcp/client";
import { isMcpServerEnabled, mcpServerOverrideLists } from "../../mcp/config";
import { addMCPServer, readMCPConfigFile, removeMCPServer, setMcpServerEnabled } from "../../mcp/config-writer";
import { normalizeMCPTransportError } from "../../mcp/errors";
import { MCPManager } from "../../mcp/manager";
import { analyzeAuthError } from "../../mcp/oauth-discovery";
import {
	findMcpServerForAuth,
	MCPOAuthCancelledError,
	McpReauthRefusalError,
	reauthorizeMcpServer,
} from "../../mcp/oauth-reauth";
import { cfgMcpAllowedServers, cfgMcpEnableProjectConfig } from "../../mcp/settings";
import type { MCPServerConfig, MCPServerConnection } from "../../mcp/types";
import { parseCommandArgs } from "../../utils/command-args";
import { openPath } from "../../utils/open";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { type ConfigScope, commandConsumed, parseNamedScopeArgs, parseSubcommand, usage } from "./parse";

interface ParsedMcpAddArgs {
	name?: string;
	scope: ConfigScope;
	url?: string;
	transport: "http" | "sse";
	authToken?: string;
	commandTokens?: string[];
}

const MCP_ADD_USAGE =
	"Usage: /mcp add <name> [--scope project|user] [--url <url> --transport http|sse] [--token <token>] [-- <command...>]";
const INVALID_SCOPE = "Invalid --scope value. Use project or user.";

interface McpConfigEntry {
	name: string;
	config: MCPServerConfig;
	/** Writable config scope; absent for definitions known only through the manager. */
	scope?: ConfigScope;
	enabled: boolean;
}

/** Project entries (including disabled ones) shadow user entries; include live discoveries absent from both. */
async function readMcpConfigEntries(
	runtime: Pick<SlashCommandRuntime, "cwd" | "settings" | "sdkMcpManager">,
	includeDiscovered = true,
) {
	const projectConfigEnabled = cfgMcpEnableProjectConfig.get(runtime.settings);
	const allowed = runtime.sdkMcpManager === undefined ? [] : cfgMcpAllowedServers.get(runtime.settings);
	const [userConfig, projectConfig] = await Promise.all([
		readMCPConfigFile(getMCPConfigPath("user", runtime.cwd)),
		projectConfigEnabled ? readMCPConfigFile(getMCPConfigPath("project", runtime.cwd)) : Promise.resolve(null),
	]);
	const overrideLists = mcpServerOverrideLists(userConfig);
	const entries = new Map<string, McpConfigEntry>();
	const scopes = [
		["project", projectConfig?.mcpServers],
		["user", userConfig.mcpServers],
	] as const;
	for (const [scope, servers] of scopes) {
		for (const name in servers) {
			if (entries.has(name) || (allowed.length > 0 && !allowed.includes(name))) continue;
			const config = servers[name]!;
			entries.set(name, { name, config, scope, enabled: isMcpServerEnabled(name, config, overrideLists) });
		}
	}
	const manager = runtime.sdkMcpManager;
	if (includeDiscovered && manager?.getCwd() === runtime.cwd) {
		for (const name of manager.getAllServerNames()) {
			if (entries.has(name) || (allowed.length > 0 && !allowed.includes(name))) continue;
			if (!projectConfigEnabled && manager.getSource(name)?.level === "project") continue;
			const config = manager.getServerConfig(name);
			if (config) entries.set(name, { name, config, enabled: isMcpServerEnabled(name, config, overrideLists) });
		}
	}
	return { entries, overrideLists, allowed };
}

export async function getMcpConfiguredServers(
	runtime: Pick<SlashCommandRuntime, "cwd" | "settings" | "sdkMcpManager">,
	includeDiscovered = true,
): Promise<McpConfigEntry[]> {
	const { entries } = await readMcpConfigEntries(runtime, includeDiscovered);
	const enabled: McpConfigEntry[] = [];
	for (const entry of entries.values()) {
		if (entry.enabled) enabled.push(entry);
	}
	return enabled;
}

export async function getSdkMcpDisableServerNames(
	runtime: Pick<SlashCommandRuntime, "cwd" | "settings" | "sdkMcpManager">,
): Promise<string[]> {
	const { entries, overrideLists, allowed } = await readMcpConfigEntries(runtime);
	const names = new Set(entries.keys());
	for (const overrides of [overrideLists.disabledServers, overrideLists.enabledServers]) {
		for (const name of overrides) {
			if (allowed.length === 0 || allowed.includes(name)) names.add(name);
		}
	}
	return [...names];
}

function parseMcpAddArgs(rest: string): ParsedMcpAddArgs | { error: string } {
	const tokens = parseCommandArgs(rest);
	const parsed: ParsedMcpAddArgs = { scope: "project", transport: "http" };
	if (tokens.length === 0) return parsed;
	let index = 0;
	if (!tokens[0]!.startsWith("-")) {
		parsed.name = tokens[0];
		index = 1;
	}
	for (; index < tokens.length; index += 2) {
		const arg = tokens[index]!;
		const value = tokens[index + 1];
		if (arg === "--") {
			parsed.commandTokens = tokens.slice(index + 1);
			break;
		}
		switch (arg) {
			case "--scope":
				if (value !== "project" && value !== "user") return { error: INVALID_SCOPE };
				parsed.scope = value;
				break;
			case "--url":
				if (!value) return { error: "Missing value for --url." };
				parsed.url = value;
				break;
			case "--transport":
				if (value !== "http" && value !== "sse") return { error: "Invalid --transport value. Use http or sse." };
				parsed.transport = value;
				break;
			case "--token":
				if (!value) return { error: "Missing value for --token." };
				parsed.authToken = value;
				break;
			default:
				return { error: `Unknown option: ${arg}` };
		}
	}
	const hasCommand = (parsed.commandTokens?.length ?? 0) > 0;
	if (!hasCommand && !parsed.url) {
		return { error: `Provide --url or -- <command...> for non-interactive add. ${MCP_ADD_USAGE}` };
	}
	if (!parsed.name) return { error: "Server name required. Usage: /mcp add <name> ..." };
	if (hasCommand && parsed.url) return { error: "Use either --url or -- <command...>, not both." };
	if (parsed.authToken && !parsed.url) return { error: "--token requires --url (HTTP/SSE transport)." };
	return parsed;
}

function buildMcpServerConfig(parsed: ParsedMcpAddArgs): MCPServerConfig | undefined {
	if (parsed.commandTokens && parsed.commandTokens.length > 0) {
		const [command, ...args] = parsed.commandTokens;
		return { type: "stdio", command: command!, args: args.length > 0 ? args : undefined } as MCPServerConfig;
	}
	if (!parsed.url) return undefined;
	return {
		type: parsed.transport === "sse" ? "sse" : "http",
		url: /^https?:\/\//i.test(parsed.url) ? parsed.url : `https://${parsed.url}`,
		headers: parsed.authToken ? { Authorization: `Bearer ${parsed.authToken}` } : undefined,
	} as MCPServerConfig;
}

async function withPreparedMcpConnection<T>(
	runtime: SlashCommandRuntime,
	name: string,
	config: MCPServerConfig,
	fn: (connection: MCPServerConnection) => Promise<T>,
): Promise<T> {
	let connection: MCPServerConnection | undefined;
	try {
		const manager = new MCPManager(runtime.cwd);
		// Auth storage must be wired in before prepareConfig so OAuth-backed
		// servers can refresh credentials and inject Authorization headers.
		manager.setAuthStorage(runtime.session.modelRegistry.authStorage);
		const resolvedConfig = await manager.prepareConfig(config);
		// Live: these commands report what the server says now, not what the host's store remembers.
		connection = await connectToServer(name, resolvedConfig, { live: true, cwd: runtime.cwd });
		return await fn(connection);
	} finally {
		if (connection) {
			// Awaited so the stdio subprocess / HTTP DELETE is released before a later connect
			// attempt, and a close failure cannot surface as an unhandled rejection.
			try {
				await disconnectServer(connection);
			} catch (err) {
				logger.warn("MCP disconnect after temporary connection failed", { name, err });
			}
		}
	}
}

/** `/mcp resources|prompts`: one line per item from every reachable configured server. */
async function listFromServers(
	runtime: SlashCommandRuntime,
	noun: "resources" | "prompts",
	collect: (serverName: string, connection: MCPServerConnection) => Promise<string[]>,
): Promise<SlashCommandResult> {
	// Bulk listings probe persisted entries only, not processes that were discovered or mounted at runtime.
	const servers = await getMcpConfiguredServers(runtime, false);
	if (servers.length === 0) {
		await runtime.output("No MCP servers configured.");
		return;
	}
	const lines: string[] = [];
	const failures: string[] = [];
	for (const { name, config } of servers) {
		try {
			lines.push(...(await withPreparedMcpConnection(runtime, name, config, c => collect(name, c))));
		} catch (error) {
			const remote = config.type === "http" || config.type === "sse";
			const detail = normalizeMCPTransportError(error, { transport: remote ? "http" : "stdio", stage: "receive" });
			const auth = remote && error instanceof Error && analyzeAuthError(error, config.url);
			const hint =
				auth && auth.requiresAuth
					? `If this server uses OAuth, run /mcp reauth ${name}.`
					: `Run /mcp test ${name} to check the connection.`;
			const status =
				detail.failure === "http_status" && typeof detail.code === "number"
					? `HTTP ${detail.code}`
					: auth && auth.requiresAuth
						? "authorization failed"
						: `${detail.failure.replaceAll("_", " ")} failure`;
			failures.push(`${name}: ${status} — ${hint}`);
		}
	}
	if (failures.length > 0) {
		lines.push(`Could not list ${noun} from:`, ...failures);
		return usage(lines.join("\n"), runtime);
	}
	await runtime.output(lines.length > 0 ? lines.join("\n") : `No ${noun} available on connected servers.`);
}

async function handleTestCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const name = rest.trim();
	if (!name) return usage("Usage: /mcp test <name>", runtime);
	const server = (await getMcpConfiguredServers(runtime)).find(item => item.name === name);
	if (!server) return usage(`Server "${name}" not found. Run /mcp list to see configured servers.`, runtime);
	try {
		await withPreparedMcpConnection(runtime, name, server.config, async connection => {
			const tools = await listTools(connection);
			const lines = [
				`Server "${name}" connected (${tools.length} tools).`,
				...tools.map(tool => `  - ${tool.name}`),
			];
			await runtime.output(lines.join("\n"));
		});
	} catch (err) {
		return usage(`Connection to "${name}" failed: ${errorMessage(err)}`, runtime);
	}
}

async function handleAddCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!rest) return usage(MCP_ADD_USAGE, runtime);
	const parsed = parseMcpAddArgs(rest);
	if ("error" in parsed) return usage(parsed.error, runtime);
	const config = buildMcpServerConfig(parsed);
	if (!parsed.name || !config) return usage(MCP_ADD_USAGE, runtime);
	try {
		await addMCPServer(getMCPConfigPath(parsed.scope, runtime.cwd), parsed.name, config);
		await runtime.output(`Added MCP server "${parsed.name}" (${parsed.scope}).`);
	} catch (err) {
		return usage(`Failed to add server: ${errorMessage(err)}`, runtime);
	}
}

/** Where a configured server lives, without leaking credentials carried in a URL's query or userinfo. */
function describeServerLocation(config: MCPServerConfig): string | undefined {
	if (config.type !== "http" && config.type !== "sse") return config.command;
	const raw = config.url;
	// A missing URL falls back to `(unknown)`; `(hidden)` is reserved for unparseable values.
	if (!raw) return undefined;
	try {
		const parsed = new URL(raw);
		return `${parsed.origin}${parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : ""}`;
	} catch {
		return "(hidden)";
	}
}

async function handleListCommand(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	try {
		const { entries } = await readMcpConfigEntries(runtime);
		await runtime.output(
			entries.size === 0
				? "No MCP servers configured."
				: Array.from(
						entries.values(),
						({ name, config, scope, enabled }) =>
							`${name} | ${config.type ?? "stdio"} | ${enabled ? "enabled" : "disabled"} | ${describeServerLocation(config) ?? "(unknown)"} [${scope ?? "discovered"}]`,
					).join("\n"),
		);
	} catch (err) {
		return usage(`Failed to list MCP servers: ${errorMessage(err)}`, runtime);
	}
}

async function handleEnableDisableCommand(
	verb: "enable" | "disable",
	rest: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const name = rest.trim();
	if (!name) return usage(`Usage: /mcp ${verb} <name>`, runtime);
	const enabled = verb === "enable";
	const manager = enabled ? undefined : runtime.sdkMcpManager;
	const allowed = cfgMcpAllowedServers.get(runtime.settings);
	if (manager !== undefined && allowed.length > 0 && !allowed.includes(name)) {
		return usage(`Server "${name}" is not allowed in this session.`, runtime);
	}
	try {
		const { cwd, settings } = runtime;
		const { entries, overrideLists } = await readMcpConfigEntries({ cwd, settings, sdkMcpManager: manager });
		const entry = entries.get(name);
		if (
			!entry &&
			(enabled || manager !== undefined) &&
			!overrideLists.disabledServers.has(name) &&
			!overrideLists.enabledServers.has(name)
		) {
			return usage(`Server "${name}" not found in user or project config.`, runtime);
		}
		await setMcpServerEnabled({
			userPath: getMCPConfigPath("user", cwd),
			projectPath: cfgMcpEnableProjectConfig.get(runtime.settings)
				? getMCPConfigPath("project", runtime.cwd)
				: undefined,
			sourcePath: entry?.scope ? getMCPConfigPath(entry.scope, runtime.cwd) : undefined,
			name,
			enabled,
		});
		const appliedLive = manager && (await manager.disconnectDisabledServer(name, cwd));
		if (appliedLive) await runtime.session.refreshMCPTools(manager.getTools());
		const scope = entry?.scope ? ` (${entry.scope} config)` : "";
		const pending =
			!enabled && manager !== undefined && !appliedLive
				? " Saved for future connections; any live connection is unchanged."
				: "";
		await runtime.output(`Server "${name}" ${enabled ? "enabled" : "disabled"}${scope}.${pending}`);
	} catch (err) {
		return usage(`Failed to ${verb} MCP server: ${errorMessage(err)}`, runtime);
	}
}

async function handleRemoveCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const parsed = parseNamedScopeArgs(rest.split(/\s+/).filter(Boolean));
	if (parsed.error) return usage(parsed.error, runtime);
	if (!parsed.name) return usage("Usage: /mcp remove <name> [--scope project|user]", runtime);
	try {
		await removeMCPServer(getMCPConfigPath(parsed.scope, runtime.cwd), parsed.name);
		await runtime.output(`Removed server "${parsed.name}" from ${parsed.scope} config.`);
	} catch (err) {
		return usage(`Failed to remove MCP server: ${errorMessage(err)}`, runtime);
	}
}

const RECONNECT_SUFFIX = {
	connected: " Server reconnected.",
	connecting: " Server reconnecting…",
	disconnected:
		" Server still disconnected; restart the session (or reconnect it interactively) to use the fresh credential.",
};

/**
 * `/mcp reauth <name>` for ACP/text/RPC mode: the shared engine in
 * `mcp/oauth-reauth.ts` (same browser flow, client-credential assembly, and
 * persistence policy as the TUI) presented as plain text.
 *
 * omp usually runs on the user's machine when driven over ACP, so opening the
 * browser works like the TUI. No clipboard copy (OSC 52 would corrupt the ACP
 * JSON-RPC stream on stdout) and no manual-code input (ACP has no composer), so
 * the redirect must reach this machine's local callback server.
 */
async function handleReauthCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	// `reauth` takes no flags: the whole rest is the name, which may contain spaces ("MaaS Slack").
	const name = rest.trim();
	if (!name) return usage("Usage: /mcp reauth <name>", runtime);
	const found = await findMcpServerForAuth(name, runtime.cwd, runtime.mcpManager, {
		preferManager: true,
		// An opted-out project config must not be resurrected (or get bindings written).
		enableProjectConfig: cfgMcpEnableProjectConfig.get(runtime.settings),
	});
	if (!found) return usage(`Server "${name}" not found. Run /mcp list to see configured servers.`, runtime);

	const emit = (text: string): void => {
		void Promise.resolve(runtime.output(text)).catch(() => {});
	};
	const run = async (): Promise<SlashCommandResult> => {
		try {
			await reauthorizeMcpServer(name, found, {
				authStorage: runtime.session.modelRegistry.authStorage,
				signal: runtime.signal,
				cwd: runtime.cwd,
				onReauthorizing: () => emit(`Reauthorizing "${name}"… opening your browser (5 minute timeout).`),
				onAuth: info => {
					openPath(info.url);
					emit(
						[
							"━━━ OAuth Authorization Required ━━━",
							"Opening your browser to authorize. If it did not open:",
							info.url,
							...(info.instructions ? ["", info.instructions] : []),
						].join("\n"),
					);
				},
				onProgress: message => emit(message),
			});
			// Hosts with a live manager for this server (ACP) pick the credential up now;
			// RPC and print mode have none, so the guidance says what to do instead.
			const state = await runtime.reconnectMcpServer?.(name, found.config);
			const suffix = state
				? RECONNECT_SUFFIX[state]
				: " Credentials apply on the next connection; restart the session if the server stays disconnected.";
			emit(`✓ Reauthorized "${name}" (${found.scope} config).${suffix}`);
		} catch (error) {
			if (error instanceof McpReauthRefusalError) return usage(error.message, runtime);
			if (error instanceof MCPOAuthCancelledError) {
				emit(`Reauthorization cancelled for "${name}".`);
				return;
			}
			return usage(`Failed to reauthorize server "${name}": ${errorMessage(error)}`, runtime);
		}
	};
	// RPC's prompt API must return immediately and keep its command queue free for
	// `abort`; a browser wait would otherwise park it for up to five minutes.
	if (runtime.runCommandInBackground) {
		runtime.runCommandInBackground(() =>
			run().then(
				() => undefined,
				() => undefined,
			),
		);
		return;
	}
	return await run();
}

const MCP_RELOAD_HELP = "  /mcp reload                                             Reload MCP runtime";
const MCP_HELP_LINES = [
	"MCP server management (ACP mode)",
	"  /mcp list                                               List configured servers",
	"  /mcp enable <name>                                      Enable a server",
	"  /mcp disable <name>                                     Disable a server",
	"  /mcp remove <name> [--scope project|user]               Remove a server",
	MCP_RELOAD_HELP,
	"  /mcp resources                                          List resources from all servers",
	"  /mcp prompts                                            List prompts from all servers",
	"  /mcp test <name>                                        Test connection to a server",
	"  /mcp reauth <name>                                      Reauthorize OAuth for a server (opens browser)",
	"  /mcp add <name> [--scope project|user] [--url <url>]    Add a server (non-interactive)",
	"  /mcp add <name> [-- <command...>]                       Add a stdio server",
	"  /mcp help                                               Show this help",
];

export function isTuiOnlyMcpSubcommand(verb: string): boolean {
	return verb === "notifications" || verb === "unauth" || verb === "reconnect";
}

async function dispatchMcp(verb: string, rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (isTuiOnlyMcpSubcommand(verb)) {
		return usage(
			verb === "notifications"
				? "MCP notifications require the TUI client (live MCPManager). Use /mcp list to see server status."
				: `/mcp ${verb} requires OAuth or browser flows only available in the TUI client.`,
			runtime,
		);
	}
	switch (verb) {
		case "":
		case "help": {
			const lines =
				runtime.reloadMcpServers === null
					? MCP_HELP_LINES.filter(line => line !== MCP_RELOAD_HELP)
					: MCP_HELP_LINES;
			await runtime.output(lines.join("\n"));
			return;
		}
		case "resources":
			return listFromServers(runtime, "resources", async (name, connection) =>
				(await listResources(connection)).map(resource => `${name}/${resource.uri}`),
			);
		case "prompts":
			return listFromServers(runtime, "prompts", async (name, connection) =>
				(await listPrompts(connection)).map(
					prompt => `${name}/${prompt.name}${prompt.description ? ` — ${prompt.description}` : ""}`,
				),
			);
		case "test":
			return handleTestCommand(rest, runtime);
		case "reauth":
			return handleReauthCommand(rest, runtime);
		case "add":
			return handleAddCommand(rest, runtime);
		case "reload": {
			if (runtime.reloadMcpServers === undefined) {
				await runtime.refreshCommands();
				await runtime.output("MCP runtime reload requested.");
				return;
			}
			try {
				const result = await runtime.reloadMcpServers?.();
				if (!result) return usage("MCP reload is unavailable in this session.", runtime);
				if (result.errors.size > 0) {
					const errors = Array.from(result.errors, ([name, message]) => `${name}: ${message}`);
					return usage(`MCP runtime reloaded with connection errors:\n${errors.join("\n")}`, runtime);
				}
			} catch (error) {
				return usage(`MCP reload failed: ${errorMessage(error)}`, runtime);
			}
			await runtime.output("MCP runtime reloaded.");
			return;
		}
		case "list":
			return handleListCommand(runtime);
		case "enable":
		case "disable":
			return handleEnableDisableCommand(verb, rest, runtime);
		case "remove":
		case "rm":
			return handleRemoveCommand(rest, runtime);
		default:
			return usage(`Unknown /mcp subcommand: ${verb}. Use /mcp help for available subcommands.`, runtime);
	}
}

/** ACP/text-mode `/mcp` handler. Shared by both dispatchers via the spec. */
export async function handleMcpAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(command.args);
	return (await dispatchMcp(verb, rest, runtime)) ?? commandConsumed();
}
