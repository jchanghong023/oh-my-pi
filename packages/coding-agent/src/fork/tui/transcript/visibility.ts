import { isRecord } from "@oh-my-pi/pi-utils";
import { isSubmittedYield } from "../../../task/yield-sections";
import { toolCommandDispatches } from "../../../tools/tool-commands";
import type { ToolResult } from "../../../ui/tools/contract";

/** A final yield result that stands in for the subagent's reply. */
export function isYieldAnswer(result: ToolResult | undefined): boolean {
	return !!result && !result.isError && isSubmittedYield(result.details);
}

function isProposal(details: unknown): boolean {
	if (!isRecord(details) || details.applied !== false) return false;
	return typeof details.totalReplacements === "number" && details.totalReplacements > 0;
}

export function hasAstEditProposal(name: string, result: ToolResult | undefined): boolean {
	if (name === "ast_edit") return !!result && !result.isError && isProposal(result.details);
	if (name !== "bash") return false;
	return toolCommandDispatches(name, result).some(
		({ tool, mode, exitCode, inner }) =>
			tool === "ast_edit" && mode === "execute" && exitCode === 0 && isProposal(inner),
	);
}
