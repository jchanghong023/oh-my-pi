/**
 * Private, structured host route for the bundled OpenWiki skill.
 *
 * The model never receives a tool for this route. While an OpenWiki invocation is active, the
 * eval tool accepts only `openwiki(<strict JSON>)` cells and hands the parsed object here; every
 * other cell gets a scoped diagnostic. The bridge validates the live user-invocation grant and
 * calls Core's pinned operations; it never reads files or shells out itself. The repository root
 * comes only from the user's `/skill:openwiki --repo <path>` selection, never from a model payload.
 */
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import type { ToolSession } from "../tools";
import {
	approvalRestrictions,
	denyError,
	extensionAnswerable,
	requestApproval,
	resolveApproval,
	resolveApprovalFromContext,
} from "../tools/approval";
import { approvalTreeSearchKey } from "../tools/approval-targets";
import { ToolError } from "../tools/tool-errors";
import { toolResult } from "../tools/tool-result";
import {
	isOpenWikiOperation,
	isSelectedOpenWikiRoot,
	type OpenWikiActivation,
	updateOpenWikiScope,
} from "../openwiki/activation";
import { createOpenWikiSession, type OpenWikiApprovalScope } from "../openwiki/core";
import { cfgEvalJs } from "./settings";
interface OpenWikiApprovalSubject {
	readonly name: string;
	readonly approval: { readonly tier: "read" | "write" };
	readonly approvalCacheTargets?: (args: unknown) => string[];
}

/** Lifecycle operations write durable run state; blocked in read-only plan mode. */
const MUTATING_OPERATIONS = new Set<string>([
	"openwiki_begin",
	"openwiki_submit_plan",
	"openwiki_next_page",
	"openwiki_submit_page",
	"openwiki_finish",
]);
const CELL_PATTERN = /^openwiki\(([\s\S]*)\)$/;

/** Operations whose upstream input requires `root`; the bridge fills it from the user's selection. */
const ROOTED_OPERATIONS = new Set<string>([
	"openwiki_begin",
	"openwiki_search",
	"openwiki_read",
	"openwiki_list_workspaces",
	"openwiki_list_wikis",
	"openwiki_source_paths",
	"openwiki_read_source",
]);

export interface OpenWikiCellRequest {
	readonly token: unknown;
	readonly op: string;
	readonly input: Record<string, unknown>;
}

/** Parse one `openwiki({...})` cell. No expressions, imports, comments or trailing text are accepted. */
export function parseOpenWikiCell(code: string): OpenWikiCellRequest {
	const match = CELL_PATTERN.exec(code.trim());
	if (!match) {
		throw new ToolError(
			'OpenWiki is active: the only allowed eval cell is `openwiki({"token":"...","op":"...","input":{...}})`. Other JavaScript is refused for this invocation.',
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[1]!);
	} catch {
		throw new ToolError("OpenWiki cell must contain exactly one strict JSON object.");
	}
	if (!isRecord(parsed) || typeof parsed.token !== "string" || typeof parsed.op !== "string") {
		throw new ToolError('OpenWiki cell JSON requires string "token" and "op" fields.');
	}
	if (!isOpenWikiOperation(parsed.op)) {
		throw new ToolError(`Unsupported OpenWiki operation: ${parsed.op}`);
	}
	const input = parsed.input ?? {};
	if (!isRecord(input)) throw new ToolError('OpenWiki cell JSON field "input" must be an object.');
	return { token: parsed.token, op: parsed.op, input };
}

interface OpenWikiToolSession extends ToolSession {
	/** Provided by AgentSession; refuses stale, replayed, cancelled or child-session grants. */
	getOpenWikiActivation?: (token: unknown) => OpenWikiActivation | undefined;
}

/** Feed Core's already-resolved target folders into OMP's normal restricted-folder approval path. */
async function approveOpenWikiScope(
	session: OpenWikiToolSession,
	scope: OpenWikiApprovalScope,
	context: AgentToolContext | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	const settings = session.settings;
	const restrictions = approvalRestrictions(settings, session.cwd);
	const subject: OpenWikiApprovalSubject = {
		name: "openwiki",
		approval: { tier: scope.kind },
		approvalCacheTargets: () => scope.roots.map(root => (scope.recursive ? approvalTreeSearchKey(root) : root)),
	};
	const args = { paths: [...scope.roots], kind: scope.kind, ...(scope.wiki ? { wiki: scope.wiki } : {}) };
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context ?? { settings });
	const resolved = resolveApproval(subject, args, approvalMode, userPolicies, undefined, restrictions, context);
	if (resolved.policy === "deny") throw denyError(resolved, subject.name);
	if (resolved.policy !== "prompt") return;
	const ui = context?.hasUI === false ? undefined : context?.ui;
	const broker = context?.approvalBroker;
	const { answer } = await untilAborted(signal, () =>
		requestApproval(ui, subject, args, {
			reason: resolved.reason,
			signal,
			grants: false,
			broker: broker
				? {
						broker,
						subject: {
							sessionId: session.getSessionId?.() ?? "",
							approvalId: crypto.randomUUID(),
							toolCallId: "openwiki-cell",
							toolName: subject.name,
							...(resolved.reason ? { reason: resolved.reason } : {}),
							approvalMode,
							safetyChecks: false,
						},
						answerable: extensionAnswerable(resolved, { hasUI: ui !== undefined, safetyChecks: false }),
					}
				: null,
		}),
	);
	if (answer === "deny") throw new ToolError("OpenWiki operation was rejected by the user.");
}

const coreSessions = new WeakMap<ToolSession, ReturnType<typeof createOpenWikiSession>>();

function coreSessionFor(session: ToolSession): ReturnType<typeof createOpenWikiSession> {
	let core = coreSessions.get(session);
	if (!core) {
		core = createOpenWikiSession();
		coreSessions.set(session, core);
	}
	return core;
}

/** Never accept a model-supplied root as authorization; the user's selection is canonical. */
function rootedInput(
	op: string,
	input: Record<string, unknown>,
	activation: OpenWikiActivation,
): Record<string, unknown> {
	if (!ROOTED_OPERATIONS.has(op)) return input;
	if (Object.hasOwn(input, "root") && !isSelectedOpenWikiRoot(input.root, activation)) {
		throw new ToolError(
			`OpenWiki can only use the repository selected by /skill:openwiki (${activation.root}). Re-invoke with --repo to target another checkout.`,
		);
	}
	return { ...input, root: activation.root };
}

/** The page-write grant ends as soon as a page is submitted, the queue completes, or the run finishes. */
function captureScope(token: string, op: string, root: string, result: unknown): void {
	if (!isRecord(result)) return;
	if (op === "openwiki_begin" && typeof result.runId === "string") {
		updateOpenWikiScope(token, {
			runId: result.runId,
			jobId: undefined,
			pageKey: undefined,
			assignedPage: undefined,
		});
		return;
	}
	if (op === "openwiki_next_page") {
		if (result.status === "pending" && isRecord(result.job) && typeof result.job.path === "string") {
			const page = path.resolve(root, result.job.path.replace(/^\/+/, ""));
			const wikiRoot = path.resolve(root, "openwiki");
			const relative = path.relative(wikiRoot, page);
			if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
				updateOpenWikiScope(token, {
					jobId: typeof result.job.id === "string" ? result.job.id : undefined,
					pageKey: result.job.path,
					assignedPage: page,
				});
			}
		} else if (result.status === "complete") {
			updateOpenWikiScope(token, { jobId: undefined, pageKey: undefined, assignedPage: undefined });
		}
	}
	if (op === "openwiki_submit_page") {
		updateOpenWikiScope(token, { jobId: undefined, pageKey: undefined, assignedPage: undefined });
	}
	if (op === "openwiki_finish") {
		updateOpenWikiScope(token, {
			runId: undefined,
			jobId: undefined,
			pageKey: undefined,
			assignedPage: undefined,
		});
	}
}

/**
 * Execute one structured cell against the pinned Core session. The activation check happens
 * before any Core call, so a token lifted from tool output, a replayed prompt or a child session
 * cannot drive the lifecycle.
 */
export async function runOpenWikiCell(
	session: OpenWikiToolSession,
	request: OpenWikiCellRequest,
	signal: AbortSignal | undefined,
	context?: AgentToolContext,
): Promise<AgentToolResult<{ openwiki: { op: string }; meta?: undefined }>> {
	if (!cfgEvalJs.get(session.settings)) {
		throw new ToolError(
			"OpenWiki requires JavaScript Eval. Enable `eval.js` (or PI_JS) and invoke `/skill:openwiki` again; no Bash or other tool can substitute for the scoped bridge.",
		);
	}
	const activation = session.getOpenWikiActivation?.(request.token);
	if (!activation) {
		throw new ToolError(
			"OpenWiki is not active for this submission. Invoke `/skill:openwiki` again in this session; copied or replayed prompts cannot use the scoped bridge.",
		);
	}
	if (MUTATING_OPERATIONS.has(request.op) && session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError("OpenWiki generation changes repository Wiki state and is blocked in read-only plan mode.");
	}
	const root = activation.root;
	const rawInput = rootedInput(request.op, request.input, activation);
	const input = request.op === "openwiki_submit_page" ? { ...rawInput, authorId: activation.token } : rawInput;
	const result = await coreSessionFor(session).execute(request.op, input, {
		cwd: root,
		signal,
		approve: scope => approveOpenWikiScope(session, scope, context, signal),
	});
	captureScope(activation.token, request.op, root, result);
	return toolResult({ openwiki: { op: request.op }, meta: undefined })
		.text(JSON.stringify(result, null, 2))
		.done();
}
