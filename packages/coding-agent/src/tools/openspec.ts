import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import openspecDescription from "../prompts/tools/openspec.md" with { type: "text" };
import { type OpenSpecRequest, runBundledOpenSpec } from "../spec-driven/openspec-core";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { PLAN_MODE_READ_ONLY_ERROR } from "./plan-mode-guard";
import type { ToolSession } from "./registry";
import { ToolError } from "./tool-errors";

// Keep the wire schema flat for providers that reject root unions. Nullable
// fields preserve explicit nulls through argument repair so we can refuse them.
const openSpecSchema = type({
	action: type(
		"'context' | 'init' | 'schemas' | 'doctor' | 'templates' | 'new_change' | 'list' | 'show' | 'status' | 'instructions' | 'validate' | 'archive' | 'lifecycle' | 'artifact_path'",
	).describe("Omit unused fields"),
	"change?": type("string | null").describe("Change ID"),
	"schema?": type("string | null").describe("Workflow schema for new_change"),
	"kind?": type("'changes' | 'specs' | 'change' | 'spec' | 'all' | null").describe(
		"list: changes/specs; show: change/spec; validate: change/spec/all",
	),
	"id?": type("string | null").describe("Item ID for show or validate"),
	"artifact?": type("string | null").describe("Artifact ID"),
	"path?": type("string | null").describe("Concrete path relative to change root"),
	"hook?": type("string | null").describe("Lifecycle hook"),
	"overview?": type("boolean | null").describe("Short show result"),
	"strict?": type("boolean | null").describe("Fail validation on warnings"),
	// Preserve an explicitly empty value as well; it must not turn into a move.
	"preview?": type("boolean | null | ''").describe("Check archive destination without moving"),
	"+": "reject",
});

type OpenSpecArgs = typeof openSpecSchema.infer;

const actionFields: Record<OpenSpecArgs["action"], readonly string[]> = {
	context: [],
	init: [],
	schemas: [],
	doctor: [],
	templates: [],
	new_change: ["change", "schema"],
	list: ["kind"],
	show: ["kind", "id", "overview"],
	status: ["change"],
	instructions: ["artifact", "change"],
	validate: ["kind", "id", "strict"],
	archive: ["change", "preview"],
	lifecycle: ["hook"],
	artifact_path: ["change", "artifact", "path"],
};

function invalidArgs(message: string): never {
	throw new ToolError(`openspec received invalid arguments: ${message}`);
}

function validateAction(args: OpenSpecArgs): asserts args is OpenSpecArgs & OpenSpecRequest {
	const allowed = actionFields[args.action];
	for (const key of Object.keys(args)) {
		if (key === "action") continue;
		if (!allowed.includes(key)) invalidArgs(`${args.action} does not accept ${key}`);
		const value = args[key as keyof OpenSpecArgs];
		if (value === null || value === "") invalidArgs(`${key} cannot be null or empty`);
	}

	switch (args.action) {
		case "new_change":
		case "archive":
			if (!args.change) invalidArgs(`${args.action} requires a change ID`);
			break;
		case "list":
			if (args.kind !== "changes" && args.kind !== "specs") invalidArgs("list requires kind changes or specs");
			break;
		case "show":
			if ((args.kind !== "change" && args.kind !== "spec") || !args.id) {
				invalidArgs("show requires kind change or spec and an ID");
			}
			break;
		case "instructions":
			if (!args.artifact || (args.artifact !== "create" && !args.change)) {
				invalidArgs("instructions requires an artifact ID and, except for create, a change ID");
			}
			break;
		case "validate":
			if (args.kind === "all") {
				if (args.id !== undefined) invalidArgs("validate with kind all does not accept an ID");
			} else if (args.kind !== "change" && args.kind !== "spec") {
				invalidArgs("validate requires kind change, spec or all");
			}
			break;
		case "lifecycle":
			if (!args.hook) invalidArgs("lifecycle requires a hook");
			break;
		case "artifact_path":
			if (!args.change || !args.artifact || !args.path) {
				invalidArgs("artifact_path requires a change ID, an artifact ID and a path");
			}
			break;
	}
}

function mutatesWorkspace(action: unknown, preview: unknown): boolean {
	return action === "init" || action === "new_change" || (action === "archive" && preview !== true);
}

function assertPlanModeWritable(session: ToolSession, action: unknown, preview: unknown): void {
	if (mutatesWorkspace(action, preview) && session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError(PLAN_MODE_READ_ONLY_ERROR);
	}
}

export class OpenSpecTool implements AgentTool<typeof openSpecSchema, unknown> {
	readonly name = "openspec";
	readonly label = "OpenSpec";
	readonly description = openspecDescription;
	readonly summary = "Inspect and manage OpenSpec changes and specifications";
	readonly loadMode = "essential";
	readonly approval = "read";
	readonly intent = "omit";
	readonly parameters = openSpecSchema;
	// Provider strict mode would require placeholder values for unused action fields.
	readonly strict = false;
	// Preserve extra root keys for a hard refusal, rather than silently retrying
	// a mutation after the generic validator repairs away unknown fields.
	readonly lenientArgValidation = true;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		params: unknown,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<unknown>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<unknown>> {
		const parsed = openSpecSchema(params);
		if (parsed instanceof type.errors) invalidArgs(parsed.summary);
		validateAction(parsed);
		assertPlanModeWritable(this.session, parsed.action, parsed.preview);
		// OpenSpec resolves its project root and schema paths at runtime. Keep read approval, but also
		// observe earlier OpenSpec mutations, which the batch classifies as reads.
		const earlier = earlierCalls(
			context,
			signal,
			mutatesWorkspace(parsed.action, parsed.preview)
				? OBSERVED_BY.write
				: call =>
						OBSERVED_BY.read(call) ||
						(call.tool instanceof OpenSpecTool && mutatesWorkspace(call.args.action, call.args.preview)),
		);
		if (earlier) await earlier;
		signal?.throwIfAborted();
		// A mode switch (e.g. ACP) can land while waiting for earlier calls of the batch; recheck live state.
		assertPlanModeWritable(this.session, parsed.action, parsed.preview);
		const details = await runBundledOpenSpec(this.session.cwd, this.session.agentDir, parsed);
		return {
			content: [{ type: "text", text: JSON.stringify(details) }],
			details,
			isError: details !== null && typeof details === "object" && "error" in details,
		};
	}
}
