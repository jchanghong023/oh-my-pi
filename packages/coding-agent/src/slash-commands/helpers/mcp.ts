import { errorMessage, getMCPConfigPath, isCompanyOffline, isRecord, logger } from "@oh-my-pi/pi-utils";
import { invalidate, loadCapability } from "../../capability";
import { type MCPServer, mcpCapability } from "../../capability/mcp";
import { INTRANET_MCP_NAME } from "../../discovery/builtin-defaults";
import { connectToServer, disconnectServer, listPrompts, listResources, listTools } from "../../mcp/client";
import {
	convertToLegacyConfig,
	isMcpServerEnabled,
	mcpServerOverrideLists,
	validateServerConfig,
} from "../../mcp/config";
import {
	addMCPServer,
	readDisabledServers,
	readEnabledServers,
	readMCPConfigFile,
	removeMCPServer,
	setMcpServerEnabled,
} from "../../mcp/config-writer";
import { normalizeMCPTransportError } from "../../mcp/errors";
import { MCPManager } from "../../mcp/manager";
import { analyzeAuthError } from "../../mcp/oauth-discovery";
import {
	findMcpServerForAuth,
	MCPOAuthCancelledError,
	McpReauthRefusalError,
	reauthorizeMcpServer,
} from "../../mcp/oauth-reauth";
import { cfgMcpAcpServers, cfgMcpEnableProjectConfig } from "../../mcp/settings";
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
	scope: ConfigScope | "builtin";
	enabled: boolean;
}

/** Configured servers, project first: a project entry (even a disabled one) shadows a same-named user entry. */
async function readMcpConfigEntries(runtime: SlashCommandRuntime, failures?: string[]) {
	const read = (scope: ConfigScope) =>
		readMCPConfigFile(getMCPConfigPath(scope, runtime.cwd))
			.then(config => {
				const raw: unknown = config;
				if (!isRecord(raw) || (raw.mcpServers !== undefined && !isRecord(raw.mcpServers))) {
					throw new Error(`Invalid ${scope} MCP config.`);
				}
				return config;
			})
			.catch(error => {
				if (!failures) throw error;
				failures.push(`Could not read all of the ${scope} MCP config.`);
				return null;
			});
	const project = cfgMcpEnableProjectConfig.get(runtime.settings);
	const [userConfig, projectConfig] = await Promise.all([read("user"), project ? read("project") : null]);
	const overrideLists = mcpServerOverrideLists(userConfig ?? {});
	const entries: McpConfigEntry[] = [];
	// ACP uses its live manager. Only intranet text queries supplement the writable files.
	let discoverKnowledge = failures && !runtime.reloadMcpServers && isCompanyOffline();
	const scopes = [
		["project", projectConfig?.mcpServers],
		["user", userConfig?.mcpServers],
	] as const;
	for (const [scope, servers] of scopes) {
		if (!servers) continue;
		for (const name in servers) {
			if (scope === "user" && projectConfig?.mcpServers && Object.hasOwn(projectConfig.mcpServers, name)) continue;
			const config = servers[name]!;
			const raw: unknown = config;
			const knowledge = discoverKnowledge && name === INTRANET_MCP_NAME;
			// Discovery infers HTTP for URL-only overrides; legacy validation defaults to stdio.
			if (
				knowledge &&
				isRecord(raw) &&
				raw.type === undefined &&
				!raw.command &&
				typeof raw.url === "string" &&
				raw.url
			)
				continue;
			if (!isRecord(raw) || (failures && !runtime.reloadMcpServers && validateServerConfig(name, config).length)) {
				if (!failures) throw new Error(`Invalid server entry in ${scope} MCP config.`);
				if (name === INTRANET_MCP_NAME) discoverKnowledge = false;
				failures.push(`${name}: invalid server entry. Could not read all of the ${scope} MCP config.`);
				continue;
			}
			if (knowledge) continue;
			entries.push({ name, config, scope, enabled: isMcpServerEnabled(name, config, overrideLists) });
		}
	}
	if (failures && discoverKnowledge) {
		const name = INTRANET_MCP_NAME;
		// A long-lived RPC session may have cached these files before a writable override changed.
		invalidate(getMCPConfigPath("user", runtime.cwd));
		if (project) invalidate(getMCPConfigPath("project", runtime.cwd));
		const { all } = await loadCapability<MCPServer>(mcpCapability.id, {
			cwd: runtime.cwd,
			filter: server => server.name === name && (project || server._source.level !== "project"),
		});
		// Discovery is priority ordered; a disabled or invalid winner must not expose the default.
		const server = all[0];
		if (server) {
			const scope = server._source.level === "native" ? "builtin" : server._source.level;
			const config = convertToLegacyConfig(server);
			if (mcpCapability.validate?.(server) || validateServerConfig(name, config).length) {
				failures.push(`${name}: invalid server entry in ${scope} MCP config.`);
			} else {
				const enabled =
					isMcpServerEnabled(name, server, overrideLists) &&
					(!server.platforms ||
						server.platforms.includes(process.platform) ||
						overrideLists.enabledServers.has(name));
				entries.push({ name, config, scope, enabled });
			}
		}
	}
	return { entries, overrideLists };
}

async function getMcpConfiguredServers(
	runtime: SlashCommandRuntime,
	failures: string[],
): Promise<Pick<McpConfigEntry, "name" | "config">[]> {
	if (!runtime.reloadMcpServers) {
		return (await readMcpConfigEntries(runtime, failures)).entries.filter(entry => entry.enabled);
	}
	const manager = runtime.mcpManager;
	return (
		manager?.getAllServerNames().flatMap(name => {
			const config = manager.getServerConfig(name);
			return config ? [{ name, config }] : [];
		}) ?? []
	);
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
		const errors = validateServerConfig(name, config);
		if (errors.length > 0) throw new Error(errors.join("; "));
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
	const failures: string[] = [];
	const servers = await getMcpConfiguredServers(runtime, failures);
	if (servers.length === 0 && failures.length === 0) {
		await runtime.output("No MCP servers configured.");
		return;
	}
	const lines: string[] = [];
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
	const failures: string[] = [];
	const server = (await getMcpConfiguredServers(runtime, failures)).find(item => item.name === name);
	if (failures.length) {
		if (!server) return usage(failures.join("\n"), runtime);
		await runtime.output(failures.join("\n"));
	}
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
		const warnings: string[] = [];
		const { entries, overrideLists } = await readMcpConfigEntries(runtime, warnings);
		const lines = new Map<string, string>();
		for (const { name, config, scope, enabled } of entries) {
			const status = enabled ? (runtime.reloadMcpServers ? "not loaded" : "enabled") : "disabled";
			lines.set(
				name,
				`${name} | ${config.type ?? "stdio"} | ${status} | ${describeServerLocation(config) ?? "(unknown)"} [${scope}]`,
			);
		}
		if (runtime.reloadMcpServers) {
			// Use the connection discovery priority even when a writable config
			// contains a lower-priority entry and the selected server is disabled.
			const selected = new Set(
				cfgMcpAcpServers.get(runtime.settings).filter(name => !runtime.mcpManager?.getServerConfig(name)),
			);
			if (selected.size) {
				const project = cfgMcpEnableProjectConfig.get(runtime.settings);
				const { all } = await loadCapability<MCPServer>(mcpCapability.id, {
					cwd: runtime.cwd,
					filter: server => selected.has(server.name) && (project || server._source.level !== "project"),
				});
				// The first row owns its name, but an equivalent server under
				// another name must not hide a configured row from this list.
				for (const server of all) {
					if (!selected.delete(server.name) || mcpCapability.validate?.(server)) continue;
					const status = isMcpServerEnabled(server.name, server, overrideLists) ? "not loaded" : "disabled";
					const transport = server.transport ?? (server.command ? "stdio" : server.url ? "http" : "stdio");
					lines.set(server.name, `${server.name} | ${transport} | ${status} [${server._source.level}]`);
				}
			}
			for (const { name, transport, disabled } of runtime.getAcpMcpServers?.() ?? []) {
				const status = disabled || overrideLists.disabledServers.has(name) ? "disabled" : "not loaded";
				lines.set(name, `${name} | ${transport} | ${status} [editor]`);
			}
			for (const { name, transport, status } of runtime.mcpManager?.listServers() ?? []) {
				lines.set(name, `${name} | ${transport} | ${status}`);
			}
		}
		if (warnings.length) {
			return usage([...lines.values(), ...warnings].join("\n"), runtime);
		}
		await runtime.output(lines.size ? [...lines.values()].join("\n") : "No MCP servers configured.");
	} catch (err) {
		return usage(`Failed to list MCP servers: ${errorMessage(err)}`, runtime);
	}
}

async function acpConfigSource(runtime: SlashCommandRuntime, name: string) {
	if (!runtime.reloadMcpServers || !cfgMcpAcpServers.get(runtime.settings).includes(name)) return;
	const project = cfgMcpEnableProjectConfig.get(runtime.settings);
	const live = runtime.mcpManager?.getSource(name);
	if (live && (project || live.level !== "project")) return live;
	const { all } = await loadCapability<MCPServer>(mcpCapability.id, {
		cwd: runtime.cwd,
		filter: server => server.name === name && (project || server._source.level !== "project"),
	});
	return all[0]?._source;
}

async function handleEnableDisableCommand(
	verb: "enable" | "disable",
	rest: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const name = rest.trim();
	if (!name) return usage(`Usage: /mcp ${verb} <name>`, runtime);
	const enabled = verb === "enable";
	try {
		const userPath = getMCPConfigPath("user", runtime.cwd);
		if (runtime.reloadMcpServers && runtime.getAcpMcpServers?.().some(server => server.name === name)) {
			if (enabled && (await readDisabledServers(userPath)).includes(name)) {
				return usage(`Server "${name}" is disabled in user config.`, runtime);
			}
			await runtime.reloadMcpServers({ name, enabled });
			await runtime.output(`Server "${name}" ${enabled ? "enabled" : "disabled"} in this session.`);
			return;
		}
		const source = await acpConfigSource(runtime, name);
		const entry = source ? undefined : (await readMcpConfigEntries(runtime)).entries.find(item => item.name === name);
		const liveConfig = runtime.mcpManager?.getServerConfig(name);
		if (!source && !entry && !liveConfig && (enabled || runtime.reloadMcpServers)) {
			const [disabledList, enabledList] = await Promise.all([
				readDisabledServers(userPath),
				readEnabledServers(userPath),
			]);
			if (!disabledList.includes(name) && !enabledList.includes(name)) {
				return usage(`Server "${name}" not found in user or project config.`, runtime);
			}
		}
		runtime.signal?.throwIfAborted();
		const writable = source?.provider === "native" || source?.provider === "mcp-json";
		const scope = writable ? source.level : entry?.scope;
		const sourcePath = entry && entry.scope !== "builtin" ? getMCPConfigPath(entry.scope, runtime.cwd) : undefined;
		await setMcpServerEnabled({
			userPath,
			projectPath: cfgMcpEnableProjectConfig.get(runtime.settings)
				? getMCPConfigPath("project", runtime.cwd)
				: undefined,
			sourcePath: source ? (writable ? source.path : null) : sourcePath,
			name,
			enabled,
		});
		await runtime.reloadMcpServers?.({ name, enabled });
		await runtime.output(`Server "${name}" ${enabled ? "enabled" : "disabled"}${scope ? ` (${scope} config)` : ""}.`);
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

const MCP_HELP_TEXT = [
	"MCP server management (ACP mode)",
	"  /mcp list                                               List configured servers",
	"  /mcp enable <name>                                      Enable a server",
	"  /mcp disable <name>                                     Disable a server",
	"  /mcp remove <name> [--scope project|user]               Remove a server",
	"  /mcp reload                                             Reload MCP runtime",
	"  /mcp resources                                          List resources from all servers",
	"  /mcp prompts                                            List prompts from all servers",
	"  /mcp test <name>                                        Test connection to a server",
	"  /mcp reauth <name>                                      Reauthorize OAuth for a server (opens browser)",
	"  /mcp add <name> [--scope project|user] [--url <url>]    Add a server (non-interactive)",
	"  /mcp add <name> [-- <command...>]                       Add a stdio server",
	"  /mcp help                                               Show this help",
].join("\n");

async function dispatchMcp(verb: string, rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	switch (verb) {
		case "":
		case "help":
			await runtime.output(MCP_HELP_TEXT);
			return;
		case "notifications":
			return usage(
				"MCP notifications require the TUI client (live MCPManager). Use /mcp list to see server status.",
				runtime,
			);
		case "unauth":
		case "reconnect":
			return usage(`/mcp ${verb} requires OAuth or browser flows only available in the TUI client.`, runtime);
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
		case "reload":
			if (runtime.reloadMcpServers) {
				await runtime.reloadMcpServers();
				await runtime.output("Reloaded MCP runtime.");
			} else {
				await runtime.refreshCommands();
				await runtime.output("MCP runtime reload requested.");
			}
			return;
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
