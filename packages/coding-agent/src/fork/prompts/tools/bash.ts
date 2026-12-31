import { prompt } from "@oh-my-pi/pi-utils";
import bashDescription from "../../../prompts/tools/bash.md" with { type: "text" };
import type { ToolSession } from "../../../tools/registry";
import { usePiToolPrompt } from "../pi/profile";
import piBashDescription from "../pi/tools/bash-main.md" with { type: "text" };

type BashContext = Parameters<typeof prompt.render<typeof bashDescription>>[1];

export function renderBashDescription(session: ToolSession, context: BashContext): string {
	return prompt.render(usePiToolPrompt(session) ? piBashDescription : bashDescription, context);
}
