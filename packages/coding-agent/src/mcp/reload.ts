import { clearCache as clearFsCache } from "../capability/fs";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MCPDiscoverOptions, MCPLoadResult, MCPManager } from "./manager";

/** The session surface an MCP reconnect rebinds. */
export interface MCPReloadHost {
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void;
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void>;
}

/**
 * Reconnect every configured server of `manager` after config or cwd changes.
 * Rebind MCP prompts and tools only when the manager has a host session.
 */
export async function reconnectMCPServers(
	manager: MCPManager,
	host: MCPReloadHost | undefined,
	options: MCPDiscoverOptions,
): Promise<MCPLoadResult> {
	await manager.disconnectAll();
	// Prompt enrichment is asynchronous. Clear commands before rediscovery so
	// removed/disabled servers cannot leave stale `/server:prompt` entries;
	// newly loaded prompts repopulate them through the manager callback.
	host?.setMCPPromptCommands([]);
	// External edits to mcp.json (not via writeMCPConfigFile) otherwise
	// keep stale env/command after reload.
	clearFsCache();
	const result = await manager.discoverAndConnect(options);
	if (host) await host.refreshMCPTools(manager.getTools());
	return result;
}
