import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord, prompt, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { type LocalProtocolOptions, resolveLocalRoot } from "./internal-urls/local-protocol";
import workspaceModeActivePrompt from "./prompts/system/workspace-mode-active.md" with { type: "text" };
import type { AgentSession } from "./session/agent-session";
import type { SessionEntry } from "./session/session-entries";
import type { SlashCommandSpec } from "./slash-commands/types";

/** Resolved write scope the reminder describes. It grants nothing on its own. */
export interface WorkspaceModeScope {
	projectRoot: string | null;
	allowedRoots: string[];
}

/** Session-scoped reminder toggle persisted as a custom entry on the active branch. */
export interface WorkspaceModeState {
	enabled: boolean;
}

export const WORKSPACE_MODE_STATE_TYPE = "workspace_mode_state";
export const WORKSPACE_MODE_CONTEXT_TYPE = "workspace-mode-context";

/** Entries must be the active branch, in session order, not the complete session tree. */
export function restoreWorkspaceModeState(entries: readonly SessionEntry[]): WorkspaceModeState {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== WORKSPACE_MODE_STATE_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data) || typeof data.enabled !== "boolean") return { enabled: false };
		return { enabled: data.enabled };
	}
	return { enabled: false };
}

/**
 * Resolve the paths the reminder names from the live cwd: the Git project root
 * when the cwd is inside one, the system temporary directory, and the session's
 * `local://` root. This only informs the model; approvals and tool policy are
 * untouched.
 */
export function resolveWorkspaceModeScope(cwd: string, localOptions: LocalProtocolOptions): WorkspaceModeScope {
	let projectRoot: string | null = null;
	try {
		projectRoot = vcs.gitInfo(cwd)?.repoRoot ?? null;
	} catch {
		// A broken .git pointer names no project root in the reminder.
	}
	const canonicalProjectRoot =
		projectRoot === null ? null : resolveEquivalentPath(projectRoot, { throughMissing: true });
	const roots = canonicalProjectRoot ? [canonicalProjectRoot] : [];
	const localRoots = [os.tmpdir(), resolveLocalRoot(localOptions)].map(root =>
		resolveEquivalentPath(root, { throughMissing: true }),
	);
	const allowedRoots: string[] = [];
	const seen = new Set<string>();
	for (const canonical of [...roots, ...localRoots]) {
		const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
		if (seen.has(key)) continue;
		seen.add(key);
		allowedRoots.push(canonical);
	}
	return { projectRoot: canonicalProjectRoot, allowedRoots };
}

/**
 * Model-bound reminder for one request. It is never appended to the transcript:
 * every request rebuilds it from the live cwd while the session toggle is on.
 */
export function buildWorkspaceModeReminder(scope: WorkspaceModeScope): UserMessage {
	return {
		role: "user",
		content: prompt.render(workspaceModeActivePrompt, {
			projectRoot: scope.projectRoot,
			allowedRoots: scope.allowedRoots,
		}),
		timestamp: Date.now(),
	};
}

/** Persisted reminders written by older builds are dropped, not replayed. */
export function isWorkspaceModeContext(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === WORKSPACE_MODE_CONTEXT_TYPE;
}

function runWorkspaceCommand(args: string, session: AgentSession): string | undefined {
	const arg = args.trim().toLowerCase();
	if (arg === "status") {
		return session.isWorkspaceModeEnabled()
			? "Workspace reminder is on for this session."
			: "Workspace reminder is off for this session.";
	}
	if (arg === "" || arg === "toggle") {
		const enabled = session.toggleWorkspaceMode().enabled;
		return `Workspace reminder ${enabled ? "enabled" : "disabled"} for this session.`;
	}
	if (arg === "on" || arg === "off") {
		const enabled = session.setWorkspaceModeEnabled(arg === "on").enabled;
		return `Workspace reminder ${enabled ? "enabled" : "disabled"} for this session.`;
	}
	return undefined;
}

const WORKSPACE_USAGE = "Usage: /workspace [on|off|status]";

/**
 * `/workspace` command node. Register it with the other mode commands; the
 * handler only flips a session-scoped reminder and grants no permissions.
 */
export const WORKSPACE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "workspace",
		description: "Toggle workspace write reminders for this session (not a sandbox)",
		inlineHint: "[on|off|status]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Workspace reminder: ${runtime.ctx.session.isWorkspaceModeEnabled() ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const reply = runWorkspaceCommand(command.args, runtime.session);
			await runtime.output(reply ?? WORKSPACE_USAGE);
			return { consumed: true };
		},
	},
];
