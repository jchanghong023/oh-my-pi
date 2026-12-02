import type { VibeCli } from "../tools/details/vibe";
import proposalPrompt from "./proposal.md" with { type: "text" };
import requirementsPrompt from "./requirements.md" with { type: "text" };
import teamPrompt from "./team.md" with { type: "text" };

export const WORK_MODE_IDS = ["requirements", "proposal", "team"] as const;
export type WorkModeId = (typeof WORK_MODE_IDS)[number];

interface WorkModeDefinition {
	readonly description: string;
	readonly prompt: string;
	readonly workers: readonly VibeCli[];
	readonly writer?: "requirement_write" | "openspec_plan";
}

export const WORK_MODES: Readonly<Record<WorkModeId, WorkModeDefinition>> = {
	requirements: {
		description: "调研项目并访谈澄清需求；仅保存已确认的需求稿",
		prompt: requirementsPrompt,
		workers: ["scout"],
		writer: "requirement_write",
	},
	proposal: {
		description: "调研项目并编写、审查 OpenSpec 方案；不修改实现",
		prompt: proposalPrompt,
		workers: ["scout", "reviewer"],
		writer: "openspec_plan",
	},
	team: {
		description: "Delegate parallel work, code reviews, and acceptance checks",
		prompt: teamPrompt,
		workers: ["fast", "good", "scout", "reviewer"],
	},
};

export function parseWorkModeId(value: unknown): WorkModeId | undefined {
	for (const id of WORK_MODE_IDS) {
		if (value === id) return id;
	}
	return undefined;
}
