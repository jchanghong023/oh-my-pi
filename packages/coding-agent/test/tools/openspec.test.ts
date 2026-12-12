import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { type AgentToolContext, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { findStrictToolSchemaViolation, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { OpenSpecTool } from "@oh-my-pi/pi-coding-agent/tools/openspec";
import { PLAN_MODE_READ_ONLY_ERROR } from "@oh-my-pi/pi-coding-agent/tools/plan-mode-guard";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { resultText, toolSession } from "../helpers/Ucodingagen5";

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
	expect(lookupBuiltinSlashCommand("proposal")).toBeUndefined();

	await using kit = new LeanSessionKit("@omp-openspec-removal-");
	const session = await kit.start({ toolNames: ["openspec", "openspec_plan"] });
	expect(session.getEnabledToolNames()).toContain("openspec");
	expect(session.getToolByName("openspec_plan")).toBeUndefined();
});

it("blocks plan-mode workspace mutations while leaving reads and archive previews available", async () => {
	await using project = await TempDir.create("@omp-openspec-plan-");
	await using agent = await TempDir.create("@omp-openspec-plan-agent-");
	const tool = new OpenSpecTool(
		toolSession(project.path(), {
			agentDir: agent.path(),
			getPlanModeState: () => ({ enabled: true, planFilePath: "local://plan.md" }),
		}),
	);
	expect(tool.approval).toBe("read");

	for (const args of [
		{ action: "init" },
		{ action: "new_change", change: "planned-change" },
		{ action: "archive", change: "planned-change" },
		{ action: "archive", change: "planned-change", preview: false },
	]) {
		await expect(tool.execute("mutate", args)).rejects.toThrow(PLAN_MODE_READ_ONLY_ERROR);
	}
	for (const args of [
		{ action: "context" },
		{ action: "list", kind: "changes" },
		{ action: "archive", change: "planned-change", preview: true },
	]) {
		await expect(tool.execute("read", args)).resolves.toHaveProperty("content");
	}
	expect(await fs.readdir(project.path())).toEqual([]);
	expect(await fs.readdir(agent.path())).toEqual([]);
});

it("lets a batched file read see an OpenSpec mutation without waiting on a preview", async () => {
	await using kit = new LeanSessionKit("@omp-openspec-order-", { keys: ["openai"] });
	const session = await kit.start({ toolNames: ["openspec", "read"] });
	const openspec = session.getToolByName("openspec")!;
	const read = session.getToolByName("read")!;
	const gates = {
		create: Promise.withResolvers<void>(),
		preview: Promise.withResolvers<void>(),
	};
	const completed: string[] = [];
	const executeOpenSpec = openspec.execute.bind(openspec);
	using _holdOpenSpec = spyOn(openspec, "execute").mockImplementation(async (...args) => {
		const [id] = args;
		if (id === "create" || id === "preview") await gates[id].promise;
		const result = await executeOpenSpec(...args);
		completed.push(id);
		return result;
	});
	const executeRead = read.execute.bind(read);
	using _driveGate = spyOn(read, "execute").mockImplementation(async (id, params, signal, onUpdate, context) => {
		const key = id === "read-created" ? "create" : "preview";
		const gate = gates[key];
		try {
			if (!context?.toolCall) throw new Error("Missing batch context for the read");
			const { toolCall } = context;
			return await executeRead(id, params, signal, onUpdate, {
				...context,
				toolCall: {
					...toolCall,
					earlierSettled(matches) {
						const pending = toolCall.earlierSettled?.(matches);
						// Let OpenSpec proceed once the native read has committed to waiting for it.
						if (pending) gate.resolve();
						return pending;
					},
				},
			});
		} finally {
			completed.push(id);
			// If the read doesn't wait, hold OpenSpec until after the actual file read.
			gate.resolve();
		}
	});

	const change = "ordered-change";
	const call = (id: string, name: string, params: Record<string, unknown>): ToolCall => ({
		type: "toolCall",
		id,
		name,
		arguments: params,
	});
	session.agent.streamFn = createMockModel({
		responses: [
			{ content: [call("init", "openspec", { action: "init" })] },
			{
				content: [
					call("create", "openspec", { action: "new_change", change }),
					call("read-created", "read", { path: `openspec/changes/${change}/.openspec.yaml` }),
				],
			},
			{
				content: [
					call("preview", "openspec", { action: "archive", change, preview: true }),
					call("read-during-preview", "read", { path: "openspec/changes" }),
				],
			},
			{ content: ["Done."] },
		],
	}).stream;
	await session.prompt("Initialize OpenSpec, create and read a change, then preview its archive and list changes.");
	await session.waitForIdle();

	const results = session.messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
	expect(results.map(({ toolCallId, isError }) => [toolCallId, isError])).toEqual([
		["init", false],
		["create", false],
		["read-created", false],
		["preview", false],
		["read-during-preview", false],
	]);
	expect(resultText(results[2]!)).toContain("schema: spec-driven");
	expect(JSON.parse(resultText(results[3]!))).toMatchObject({ changed: false });
	expect(resultText(results[4]!)).toContain(change);
	expect(completed).toEqual(["init", "create", "read-created", "read-during-preview", "preview"]);
});

it("rechecks plan mode when a batch predecessor switches modes while the call waits", async () => {
	await using project = await TempDir.create("@omp-openspec-plan-switch-");
	await using agent = await TempDir.create("@omp-openspec-plan-switch-agent-");
	let planMode = false;
	const tool = new OpenSpecTool(
		toolSession(project.path(), {
			agentDir: agent.path(),
			getPlanModeState: () => (planMode ? { enabled: true, planFilePath: "local://plan.md" } : undefined),
		}),
	);
	const gate = Promise.withResolvers<void>();
	const context: Pick<AgentToolContext, "toolCall"> = {
		toolCall: {
			batchId: "batch",
			index: 1,
			total: 2,
			toolCalls: [{ id: "prior", name: "write" }],
			earlierSettled: () => gate.promise,
		},
	};
	// execute reaches `await earlier` synchronously; flipping the mode now exercises the post-wait recheck.
	const pending = tool.execute(
		"mutate",
		{ action: "new_change", change: "switched" },
		undefined,
		undefined,
		context as AgentToolContext,
	);
	planMode = true;
	gate.resolve();
	await expect(pending).rejects.toThrow(PLAN_MODE_READ_ONLY_ERROR);
	expect(await fs.readdir(project.path())).toEqual([]);
	expect(await fs.readdir(agent.path())).toEqual([]);
});
