import { formatModelStringWithRouting } from "../config/model-resolver";
import type { AgentSession } from "../session/agent-session";
import type { WorkModeId } from "../work-modes/definitions";
import { type VibeOwnerScope, type VibeParentSession, VibeSessionRegistry } from "./runtime";

export function vibeParentSession(session: AgentSession): VibeParentSession {
	return {
		getAgentId: () => session.getAgentId() ?? null,
		getSessionId: () => session.sessionManager.getSessionId(),
		getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
		parentSessionKey: session.instanceKey,
		sessionManager: session.sessionManager,
		asyncJobManager: session.asyncJobManager,
		settings: session.settings,
		getActiveModelString: () => (session.model ? formatModelStringWithRouting(session.model) : undefined),
	};
}

/** Use the saved roster on resume; older entries may not contain one. */
export function readPersistedToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || !value.every(name => typeof name === "string")) return undefined;
	return value;
}

export async function installVibeModeTools(
	session: AgentSession,
	scope: VibeOwnerScope,
	workModeId?: WorkModeId,
): Promise<void> {
	const baseTools = ["read"];
	if (session.hasBuiltInTool("todo")) baseTools.push("todo");
	VibeSessionRegistry.global().activateScope(scope);
	await session.activateVibeTools(baseTools, workModeId);
}

export async function uninstallVibeMode(
	session: AgentSession,
	parent: VibeParentSession,
	scope: VibeOwnerScope | undefined,
	previousTools: string[],
): Promise<number> {
	let killed = 0;
	// A queued input must not restart until both the workers and the mode tools are gone.
	await session.withQueueDrainPaused(async () => {
		if (session.isStreaming || (session.settings.maxContext && session.isRetrying)) await session.abort();
		killed = await VibeSessionRegistry.global().killAll(parent, scope);
		await session.deactivateVibeTools(previousTools);
		await session.setVibeModeState(undefined);
	});
	return killed;
}
