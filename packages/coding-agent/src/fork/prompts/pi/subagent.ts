import { prompt } from "@oh-my-pi/pi-utils";
import subagentTemplate from "../../../prompts/system/subagent-system-prompt.md" with { type: "text" };
import piSubagentTemplate from "./system/subagent-system-prompt.md" with { type: "text" };

type SubagentContext = Parameters<typeof prompt.render<typeof subagentTemplate>>[1];

export function renderSubagentPrompt(
	piMode: boolean | undefined,
	toolNames: readonly string[] | undefined,
	context: SubagentContext,
): string {
	if (piMode && !toolNames?.includes("wait")) {
		return prompt.render(piSubagentTemplate, { ...context, noWait: true, hasBash: toolNames?.includes("bash") });
	}
	return prompt.render(subagentTemplate, context);
}
