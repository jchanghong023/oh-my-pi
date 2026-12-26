import type { AgentSession } from "../session/agent-session";
import type { MCPManager } from "./manager";

/** Populated by SDK creation only for the session that owns manager teardown. */
export const ownedSessionMcpManagers = new WeakMap<AgentSession, MCPManager>();
