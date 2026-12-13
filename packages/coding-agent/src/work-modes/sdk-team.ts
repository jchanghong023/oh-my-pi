import type { AgentSession } from "../session/agent-session";
import type { PromptOptions } from "../session/agent-session-types";
import { createPersistedSubagentReviverFactory } from "../task/persisted-revive";
import { installVibeModeTools, readPersistedToolNames, uninstallVibeMode, vibeParentSession } from "../vibe/mode";
import { type VibeOwnerScope, VibeSessionRegistry } from "../vibe/runtime";
import { parseWorkModeId } from "./definitions";

export type SdkTeamExitConfirmation = (request: {
	title: string;
	message: string;
	defaultValue: false;
}) => boolean | undefined | Promise<boolean | undefined>;

export interface SdkTeamController {
	isAvailable(): boolean;
	toggle(
		initialPrompt: string,
		options: PromptOptions | undefined,
		output: (message: string) => void,
	): Promise<boolean>;
}

type TeamPrompt = (text: string, options: PromptOptions | undefined) => Promise<boolean>;

interface ActiveTeam {
	readonly scope: VibeOwnerScope;
	readonly previousTools: string[];
}

interface TeamLifecycle {
	restore(): Promise<void>;
	toggle(
		initialPrompt: string,
		options: PromptOptions | undefined,
		output: (message: string) => void,
		confirm: SdkTeamExitConfirmation | undefined,
		submitPrompt: TeamPrompt,
	): Promise<boolean>;
}

function attachTeamLifecycle(session: AgentSession): TeamLifecycle {
	const manager = session.sessionManager;
	const registry = VibeSessionRegistry.global();
	const parent = vibeParentSession(session);
	const revive = createPersistedSubagentReviverFactory(session.getSdkTeamWorkerReviveContext());
	const savedMode = () => manager.getBranchView().findLast(entry => entry.type === "mode_change");
	let active: ActiveTeam | undefined;
	let suspension: Promise<number> | undefined;

	async function suspend(): Promise<void> {
		if (active) {
			suspension ??= registry.suspendScope(active.scope, session.asyncJobManager);
			await suspension;
		}
	}

	async function beforeSwitch(): Promise<void> {
		const source = active;
		if (!source) return;
		if (session.isStreaming) await session.abort({ goalReason: "internal" });
		await suspend();
		// Restore the source's roster before the switch loads the target's tool setup.
		await session.deactivateVibeTools(source.previousTools);
		await session.setVibeModeState(undefined);
		active = undefined;
		suspension = undefined;
	}

	async function enter(scope: VibeOwnerScope, previousTools: string[]): Promise<ActiveTeam | undefined> {
		await installVibeModeTools(session, scope, "team");
		if (session.isDisposed) return;
		const team = { scope, previousTools };
		active = team;
		await session.setVibeModeState({ enabled: true, workModeId: "team" });
		return team;
	}

	async function restore(): Promise<void> {
		if (!session.supportsSdkTeam) return;
		if (active) await beforeSwitch();
		const saved = savedMode();
		if (saved?.mode !== "vibe" || saved.data?.workModeId !== "team") return;
		const scope = registry.ownerScope(parent);
		let restored: ActiveTeam | undefined;
		try {
			// Rebind persisted workers to the SDK host, whose registry can differ from the executor's.
			await registry.rehydrate(parent, revive);
			if (!session.isDisposed) {
				restored = await enter(
					scope,
					readPersistedToolNames(saved.data.previousTools) ?? session.getEnabledToolNames(),
				);
			}
		} finally {
			if (!restored) await registry.suspendScope(scope, session.asyncJobManager);
		}
	}

	async function exit(team: ActiveTeam, output: (message: string) => void): Promise<void> {
		const count = await uninstallVibeMode(session, parent, team.scope, team.previousTools);
		active = undefined;
		suspension = undefined;
		output(
			count === 0 ? "/team disabled." : `/team disabled. Stopped ${count} worker session${count === 1 ? "" : "s"}.`,
		);
	}

	function entryConflict(): string | undefined {
		const saved = savedMode();
		const vibeState = session.getVibeModeState();
		const goalState = session.getGoalModeState();
		if (vibeState?.enabled || saved?.mode === "vibe") {
			return `Exit /${vibeState?.workModeId ?? parseWorkModeId(saved?.data?.workModeId) ?? "vibe"} first.`;
		}
		if (session.getPlanModeState()?.enabled || saved?.mode === "plan") return "Exit plan mode first.";
		if (
			goalState?.enabled ||
			goalState?.goal.status === "paused" ||
			saved?.mode === "goal" ||
			saved?.mode === "goal_paused"
		) {
			return "Exit goal mode first.";
		}
		return undefined;
	}

	async function toggle(
		initialPrompt: string,
		options: PromptOptions | undefined,
		output: (message: string) => void,
		confirm: SdkTeamExitConfirmation | undefined,
		submitPrompt: TeamPrompt,
	): Promise<boolean> {
		const currentInput = () => session.supportsSdkTeam && options?.isStillCurrent?.() !== false;
		const action = await session.runSdkTeamTransition(async () => {
			if (!currentInput()) return;
			const generation = session.sessionTransitionGeneration;
			const current = active;
			if (current) {
				if (registry.hasActiveWork(current.scope)) return { kind: "confirm", team: current, generation } as const;
				await exit(current, output);
				return;
			}
			const conflict = entryConflict();
			if (conflict) {
				output(conflict);
				return;
			}
			const team = await enter(registry.ownerScope(parent), session.getEnabledToolNames());
			if (!team) return;
			manager.appendModeChange("vibe", { workModeId: "team", previousTools: team.previousTools });
			await manager.ensureOnDisk();
			await manager.flush();
			if (session.isStreaming) await session.sendVibeModeContext({ deliverAs: "steer" });
			output("/team enabled.");
			return { kind: "prompt", team, generation } as const;
		});
		if (!action) return false;
		const sameTeam = () =>
			currentInput() && active === action.team && session.sessionTransitionGeneration === action.generation;
		if (action.kind === "confirm") {
			if (!sameTeam() || !confirm) return false;
			const confirmed = await confirm({
				title: "Exit /team?",
				message: "Exiting stops running workers and cancels their queued work.",
				defaultValue: false,
			});
			if (confirmed !== true || !sameTeam()) return false;
			// Do not keep the session transition queue occupied by the host's dialog.
			// Recheck the instance and generation after admission to the queue.
			await session.runSdkTeamTransition(async () => {
				if (sameTeam()) await exit(action.team, output);
			});
			return false;
		}
		if (!initialPrompt || !sameTeam()) return false;
		return submitPrompt(initialPrompt, {
			...options,
			richText: undefined,
			streamingBehavior: options?.streamingBehavior ?? "steer",
			isStillCurrent: sameTeam,
		});
	}

	session.setSdkTeamLifecycle({
		beforeSwitch,
		afterSwitch: restore,
		dispose: suspend,
		getChatWorker: id =>
			active && active.scope.parentSessionId === session.sessionManager.getSessionId()
				? registry.getChatWorker(active.scope, session.instanceKey, id)
				: undefined,
	});
	return { restore, toggle };
}

// Several SDK adapters can expose different confirmation channels for one session.
const lifecycles = new WeakMap<AgentSession, Promise<TeamLifecycle | undefined>>();
const unavailable: SdkTeamController = { isAvailable: () => false, toggle: async () => false };

export async function createSdkTeamController(
	session: AgentSession,
	confirm?: SdkTeamExitConfirmation,
	submitPrompt: TeamPrompt = (text, options) => session.prompt(text, options),
): Promise<SdkTeamController> {
	if (!session.supportsSdkTeam) return unavailable;
	let ready = lifecycles.get(session);
	if (!ready) {
		const lifecycle = attachTeamLifecycle(session);
		ready = session
			.runSdkTeamTransition(async () => {
				await lifecycle.restore();
				return lifecycle;
			})
			.catch(error => {
				session.setSdkTeamLifecycle(undefined);
				lifecycles.delete(session);
				throw error;
			});
		lifecycles.set(session, ready);
	}
	const lifecycle = await ready;
	if (!lifecycle) return unavailable;
	return {
		isAvailable: () => session.supportsSdkTeam,
		toggle: (text, options, output) => lifecycle.toggle(text, options, output, confirm, submitPrompt),
	};
}
