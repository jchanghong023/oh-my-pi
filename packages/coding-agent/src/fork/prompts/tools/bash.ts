import { prompt } from "@oh-my-pi/pi-utils";
import bashDescription from "../../../prompts/tools/bash.md" with { type: "text" };
import type { ToolSession } from "../../../tools/registry";
import piBashDescription from "../pi/tools/bash.md" with { type: "text" };

type BashContext = Parameters<typeof prompt.render<typeof bashDescription>>[1];

export function renderBashDescription(session: ToolSession, context: BashContext): string {
	if (session.piMode && (session.taskDepth ?? 0) > 0 && !session.isToolActive?.("wait")) {
		// The public template also accepts noWait=false. Built-in tools use upstream for that case.
		return prompt.render(piBashDescription, { ...context, noWait: true });
	}
	return prompt.render(bashDescription, context);
}
