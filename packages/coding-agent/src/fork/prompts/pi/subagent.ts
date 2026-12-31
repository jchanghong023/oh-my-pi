import { prompt } from "@oh-my-pi/pi-utils";
import subagentTemplate from "../../../prompts/system/subagent-system-prompt.md" with { type: "text" };
import piSubagentTemplate from "./system/subagent-system-prompt.md" with { type: "text" };
import windowsGuidance from "./tools/bash-windows.md" with { type: "text" };

type SubagentContext = Parameters<typeof prompt.render<typeof subagentTemplate>>[1];

export function renderSubagentPrompt(
	piMode: boolean | undefined,
	toolNames: readonly string[] | undefined,
	context: SubagentContext,
): string {
	if (!piMode) return prompt.render(subagentTemplate, context);
	const hasBash = toolNames?.includes("bash");
	const description = prompt.render(piSubagentTemplate, { ...context, noWait: !toolNames?.includes("wait"), hasBash });
	return hasBash && process.platform === "win32" ? `${description}\n\n${windowsGuidance.trim()}` : description;
}
