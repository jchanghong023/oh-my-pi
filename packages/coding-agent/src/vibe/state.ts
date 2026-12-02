import type { WorkModeId } from "../work-modes/definitions";

/** Vibe mode session-level state, mirroring {@link ../plan-mode/state.ts}. */
export interface VibeModeState {
	enabled: boolean;
	workModeId?: WorkModeId;
}
