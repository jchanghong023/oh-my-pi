import requirementsPrompt from "../fork/prompts/modes/requirements.md" with { type: "text" };
import solutionPrompt from "../fork/prompts/modes/solution.md" with { type: "text" };
import teamPrompt from "../fork/prompts/modes/team.md" with { type: "text" };
import type { VibeCli } from "../tools/details/vibe";

export const WORK_MODE_IDS = ["requirements", "solution", "team"] as const;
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
		workers: ["scan"],
	},
	solution: {
		description: "将指定 IR 拆成 SR 并维护方案文档",
		prompt: solutionPrompt,
		workers: ["scout", "reviewer"],
	},
	team: {
		description: "Delegate parallel work, code reviews, and acceptance checks",
		prompt: teamPrompt,
		workers: ["fast", "good", "scout", "reviewer", "tester"],
	},
};

export function isDocumentWorkMode(mode: WorkModeId | undefined): mode is "requirements" | "solution" {
	return mode === "requirements" || mode === "solution";
}

export function parseWorkModeId(value: unknown): WorkModeId | undefined {
	for (const id of WORK_MODE_IDS) {
		if (value === id) return id;
	}
	return undefined;
}
