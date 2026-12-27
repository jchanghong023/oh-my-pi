import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import openspecDescription from "../prompts/tools/openspec.md" with { type: "text" };
import { bundledOpenSpecCore, type OpenSpecRequest, runBundledOpenSpec } from "../spec-driven/openspec-core";
import { approvalDatedChildTreeKey } from "./approval";
import { approvalCacheKeyForPath } from "./approval-cache";
import { approvalTreeSearchKey } from "./approval-targets";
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

function openSpecEffect({ action, preview }: Readonly<Record<string, unknown>>): "read" | "write" {
	return action === "init" || action === "new_change" || (action === "archive" && preview !== true) ? "write" : "read";
}

function assertPlanModeWritable(session: ToolSession, effect: "read" | "write"): void {
	if (effect === "write" && session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError(PLAN_MODE_READ_ONLY_ERROR);
	}
}

/** OpenSpec's own filesystem targets, excluding the tool's internal bundled-resource cache. */
function restrictionPaths(cwd: string, args: OpenSpecArgs): string[] {
	const core = bundledOpenSpecCore();
	const nearestRoot = core.findRepoPlanningRootSync(cwd);
	const root = args.action === "init" ? cwd : nearestRoot;
	if (root === null) return [];
	const planning = path.join(root, "openspec");
	const changes = path.join(planning, "changes");
	const archive = path.join(changes, "archive");
	const specs = path.join(planning, "specs");
	const configs = (dir: string) => [path.join(dir, "config.yaml"), path.join(dir, "config.yml")];
	const targets = configs(planning).map(approvalCacheKeyForPath);
	const exact = (...paths: string[]) => targets.push(...paths.map(approvalCacheKeyForPath));
	const tree = (dir: string) => targets.push(approvalTreeSearchKey(approvalCacheKeyForPath(dir)));
	const schemas = () => {
		tree(path.join(planning, "schemas"));
		tree(core.getUserSchemasDir());
	};
	const change = (id?: string | null) => tree(id ? path.join(changes, id) : changes);
	const spec = (id?: string | null) => {
		if (id) exact(path.join(specs, id, "spec.md"));
		else tree(specs);
	};

	switch (args.action) {
		case "init":
			exact(planning, changes, specs, archive, path.join(specs, ".gitkeep"), path.join(archive, ".gitkeep"));
			if (nearestRoot && nearestRoot !== root) exact(...configs(path.join(nearestRoot, "openspec")));
			break;
		case "new_change":
			exact(changes, specs, archive);
			if (args.change) exact(path.join(changes, args.change, ".openspec.yaml"));
			schemas();
			break;
		case "archive":
			change(args.change);
			exact(archive, path.join(archive, ".openspec-archive.lock"));
			// The core adds its local date only at execution, so protect every date
			// for this change without treating unrelated archived changes as targets.
			if (args.change) targets.push(approvalDatedChildTreeKey(approvalCacheKeyForPath(archive), args.change));
			break;
		case "context":
		case "doctor":
			exact(planning, changes, specs, archive);
			break;
		case "schemas":
		case "templates":
			schemas();
			break;
		case "list":
		case "show":
			if (args.kind === "spec" || args.kind === "specs") spec(args.id);
			else {
				change(args.id);
				schemas();
			}
			break;
		case "status":
		case "artifact_path":
			change(args.change);
			schemas();
			break;
		case "instructions":
			if (args.artifact !== "create" || args.change) {
				change(args.change);
				if (args.artifact !== "archive") schemas();
			}
			break;
		case "validate":
			if (args.kind !== "spec") {
				change(args.id);
				// Validating deltas may compare them against any formal spec.
				tree(specs);
			} else spec(args.id);
			break;
	}
	return targets;
}

export class OpenSpecTool implements AgentTool<typeof openSpecSchema, unknown> {
	readonly name = "openspec";
	readonly label = "OpenSpec";
	readonly description = openspecDescription;
	readonly summary = "Inspect and manage OpenSpec changes and specifications";
	readonly loadMode = "essential";
	readonly approval = "read";
	readonly effect = openSpecEffect;
	readonly intent = "omit";
	readonly parameters = openSpecSchema;
	// Provider strict mode would require placeholder values for unused action fields.
	readonly strict = false;
	// Preserve extra root keys for a hard refusal, rather than silently retrying
	// a mutation after the generic validator repairs away unknown fields.
	readonly lenientArgValidation = true;
	readonly #approvalTargets = new WeakMap<object, { cwd: string; paths: readonly string[] } | undefined>();

	constructor(private readonly session: ToolSession) {}

	// Only bind the final input (after extension preflight), not preliminary approval queries.
	readonly bindApprovalTargets = (args: unknown): void => {
		if (isRecord(args)) this.#approvalTargets.set(args, undefined);
	};

	readonly approvalRestrictionPaths = (args: unknown): readonly string[] | undefined => {
		if (!isRecord(args)) return undefined;
		const parsed = openSpecSchema(args);
		if (parsed instanceof type.errors) return undefined;
		const cwd = this.session.cwd;
		const paths = restrictionPaths(cwd, parsed);
		if (this.#approvalTargets.has(args)) this.#approvalTargets.set(args, { cwd, paths });
		return paths;
	};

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
		const effect = this.effect(parsed);
		const approvedTargets = isRecord(params) ? this.#approvalTargets.get(params) : undefined;
		assertPlanModeWritable(this.session, effect);
		// The approval wrapper waits before binding targets; direct callers still wait here.
		if (!isRecord(params) || !this.#approvalTargets.has(params)) {
			const earlier = earlierCalls(context, signal, OBSERVED_BY[effect]);
			if (earlier) await earlier;
		}
		signal?.throwIfAborted();
		// A mode switch (e.g. ACP) can land while waiting for earlier calls of the batch; recheck live state.
		assertPlanModeWritable(this.session, effect);
		const cwd = this.session.cwd;
		const details = await runBundledOpenSpec(
			cwd,
			this.session.agentDir,
			parsed,
			approvedTargets &&
				(() => {
					signal?.throwIfAborted();
					assertPlanModeWritable(this.session, effect);
					const current =
						cwd === approvedTargets.cwd && this.session.cwd === cwd ? restrictionPaths(cwd, parsed) : undefined;
					if (
						!current ||
						current.length !== approvedTargets.paths.length ||
						current.some((target, i) => target !== approvedTargets.paths[i])
					) {
						throw new ToolError(
							"OpenSpec targets changed during approval. Retry the call against the current project.",
						);
					}
				}),
		);
		return {
			content: [{ type: "text", text: JSON.stringify(details) }],
			details,
			isError: details !== null && typeof details === "object" && "error" in details,
		};
	}
}
