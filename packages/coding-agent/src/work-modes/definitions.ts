import type { VibeCli } from "../tools/details/vibe";
import requirementsPrompt from "./requirements.md" with { type: "text" };
import teamPrompt from "./team.md" with { type: "text" };

export const WORK_MODE_IDS = ["requirements", "team"] as const;
export type WorkModeId = (typeof WORK_MODE_IDS)[number];

interface WorkModeDefinition {
	readonly description: string;
	readonly prompt: string;
	readonly workers: readonly VibeCli[];
}

export const WORK_MODES: Readonly<Record<WorkModeId, WorkModeDefinition>> = {
	requirements: {
		description: "调研项目并访谈澄清需求；仅保存已确认的需求稿",
		prompt: requirementsPrompt,
		workers: ["scout"],
	},
	team: {
		description: "Delegate parallel work, code reviews, and acceptance checks",
		prompt: teamPrompt,
		workers: ["fast", "good", "scout", "minireviewer"],
	},
};

export function parseWorkModeId(value: unknown): WorkModeId | undefined {
	for (const id of WORK_MODE_IDS) {
		if (value === id) return id;
	}
	return undefined;
}
