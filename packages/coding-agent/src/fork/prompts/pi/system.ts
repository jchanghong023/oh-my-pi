import { prompt } from "@oh-my-pi/pi-utils";
import piSystemPrompt from "./system/pi.md" with { type: "text" };

export function renderPiMainPrompt(): string {
	return prompt.render(piSystemPrompt, { delegation: true }).trim();
}

export function renderPiSubagentPrompt(toolNames: readonly string[]): string {
	return prompt
		.render(piSystemPrompt, {
			filterTools: true,
			bash: toolNames.includes("bash"),
			read: toolNames.includes("read"),
			grep: toolNames.includes("grep"),
			edit: toolNames.includes("edit"),
			write: toolNames.includes("write"),
		})
		.trim();
}
