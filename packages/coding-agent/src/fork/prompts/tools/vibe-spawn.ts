import { prompt } from "@oh-my-pi/pi-utils";
import vibeSpawnDescription from "../../../prompts/tools/vibe-spawn.md" with { type: "text" };
import type { WorkModeId } from "../../../work-modes/definitions";
import specialistSpawnDescription from "./vibe-spawn.md" with { type: "text" };

export function renderVibeSpawnPrompt(mode: WorkModeId | undefined) {
	if (mode === undefined) {
		return {
			summary: "Start a persistent fast/good worker session",
			description: prompt.render(vibeSpawnDescription),
		};
	}
	return {
		summary: "Start a persistent bundled worker session",
		description: prompt.render(specialistSpawnDescription, { specialist: true, team: mode === "team" }),
	};
}
