import { formatModelStringWithRouting } from "../config/model-resolver";
import type { AgentSession } from "../session/agent-session";
import type { VibeParentSession } from "./runtime";

export function vibeParentSession(session: AgentSession): VibeParentSession {
	return {
		getAgentId: () => session.getAgentId() ?? null,
		getSessionId: () => session.sessionManager.getSessionId(),
		getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
		parentSessionKey: session.instanceKey,
		sessionManager: session.sessionManager,
		asyncJobManager: session.asyncJobManager,
		settings: session.settings,
		// Restored workers resolve against this session's active model, not the settings default.
		getActiveModelString: () => (session.model ? formatModelStringWithRouting(session.model) : undefined),
	};
}
