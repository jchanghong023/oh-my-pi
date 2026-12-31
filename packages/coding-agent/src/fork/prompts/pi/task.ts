import type { AgentDefinition } from "../../../task/types";

const bundledRoles: Record<string, string> = {
	scout: "explore unknown files",
	scan: "focused evidence",
	reviewer: "defects, data loss, simplification",
	"security-reviewer": "security audit",
	tester: "write/review tests",
	task: "general work",
	sonic: "mechanical work only",
};

export function piTaskAgent(agent: AgentDefinition, omitModel: boolean) {
	const bundled = agent.source === "bundled";
	let description = bundled ? (bundledRoles[agent.name] ?? agent.description) : agent.description;
	// Keep the model mention's name and speed/effort guidance without repeating the restriction.
	if (omitModel) description = description.replace("omit `effort` and `model`", "omit `model` and `effort`");
	return {
		description,
		tools: bundled ? undefined : agent.tools?.filter(tool => tool !== "yield"),
		omitModel: omitModel && !description.includes("omit `model`"),
	};
}
