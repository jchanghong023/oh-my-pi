import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { findStrictToolSchemaViolation, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { BUILTIN_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { OpenSpecTool } from "@oh-my-pi/pi-coding-agent/tools/openspec";
import { TempDir } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { toolSession } from "../helpers/Ucodingagen5";

it("exposes a flat object schema accepted by providers that reject root unions", () => {
	const tool = new OpenSpecTool(toolSession("."));
	const wire = toolWireSchema(tool);
	expect(wire).toMatchObject({ type: "object", required: ["action"], additionalProperties: false });
	expect(findStrictToolSchemaViolation(wire, "#", { rejectRootObjectUnion: true })).toBeNull();
});

it("rejects malformed or surplus direct and model arguments before touching project or agent files", async () => {
	await using project = await TempDir.create("@omp-openspec-invalid-");
	await using agent = await TempDir.create("@omp-openspec-invalid-agent-");
	const tool = new OpenSpecTool(toolSession(project.path(), { agentDir: agent.path() }));

	for (const args of [
		{ action: "exec" },
		{ action: "init", command: "openspec init" },
		{ action: "init", argv: ["init"] },
		{ action: "init", change: "from-another-action" },
		{ action: "init", command: null },
		{ action: "init", change: null },
		{ action: "new_change", change: "new-contract", schema: "" },
		{ action: "instructions", artifact: "apply" },
		{ action: "instructions", artifact: "create", path: "proposal.md" },
		{ action: "list", kind: "change" },
		{ action: "show", kind: "specs", id: "item" },
		{ action: "validate", kind: "all", id: "item" },
		{ action: "archive", change: "keep-me", preview: null },
		{ action: "archive", change: "keep-me", preview: "" },
		{ action: "new_change" },
	]) {
		await expect(tool.execute("direct", args)).rejects.toThrow("openspec received invalid arguments");
		const routed = validateAgentToolArguments(tool, {
			type: "toolCall",
			id: "routed",
			name: tool.name,
			arguments: args,
		});
		await expect(tool.execute("routed", routed)).rejects.toThrow("openspec received invalid arguments");
	}
	expect(await fs.readdir(project.path())).toEqual([]);
	expect(await fs.readdir(agent.path())).toEqual([]);
});

it("leaves /proposal unclaimed and exposes only native OpenSpec, not openspec_plan", async () => {
	expect(BUILTIN_SLASH_COMMANDS.map(command => command.name)).not.toContain("proposal");
	expect(await tuiSlash({}).run("/proposal draft export support")).toBe(false);

	await using kit = new LeanSessionKit("@omp-openspec-removal-");
	const session = await kit.start({ toolNames: ["openspec", "openspec_plan"] });
	expect(session.getEnabledToolNames()).toContain("openspec");
	expect(session.getToolByName("openspec_plan")).toBeUndefined();
});
