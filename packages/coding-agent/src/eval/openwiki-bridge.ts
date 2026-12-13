/**
 * In-process OpenWiki route for the current Eval session's project.
 *
 * The eval tool forwards only an explicit `openwiki({op,input})` cell here;
 * ordinary JavaScript and Python cells are untouched and keep their normal
 * backend.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../tools";
import { approvalRestrictions, denyError, resolveApproval, resolveApprovalFromContext } from "../tools/approval";
import { approvalTreeSearchKey } from "../tools/approval-targets";
import { ToolError } from "../tools/tool-errors";
import {
	createOpenWikiSession,
	OPENWIKI_OPERATIONS,
	OPENWIKI_WRITE_OPERATIONS,
	type OpenWikiApprovalScope,
	type OpenWikiSession,
} from "../openwiki/core";
import { type EvalPreludeContext, requestEvalHostApproval } from "./preludes";
import { cfgEvalJs } from "./settings";

const CELL_PATTERN = /^openwiki\(([\s\S]*)\)$/;

export interface OpenWikiCellRequest {
	readonly op: string;
	readonly input: Record<string, unknown>;
}

/** Recognize only the exact strict JSON envelope with a real operation; never throws for ordinary code. */
export function tryParseOpenWikiCell(code: string): OpenWikiCellRequest | undefined {
	const match = CELL_PATTERN.exec(code.trim());
	if (!match) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[1]!);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.op !== "string" || !OPENWIKI_OPERATIONS.includes(parsed.op)) return undefined;
	const input = parsed.input ?? {};
	if (!isRecord(input)) return undefined;
	return { op: parsed.op, input };
}

async function approveOpenWikiScope(scope: OpenWikiApprovalScope, evalContext: EvalPreludeContext): Promise<void> {
	const { session, context } = evalContext;
	const settings = session.settings;
	const restrictions = approvalRestrictions(settings, session.cwd);
	const subject = {
		name: "openwiki",
		approval: { tier: scope.kind },
		approvalCacheTargets: () => scope.roots.map(root => (scope.recursive ? approvalTreeSearchKey(root) : root)),
	};
	const args = { paths: [...scope.roots], kind: scope.kind };
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context ?? { settings });
	const resolved = resolveApproval(subject, args, approvalMode, userPolicies, undefined, restrictions, context);
	if (resolved.policy === "deny") throw denyError(resolved, subject.name);
	if (resolved.policy !== "prompt") return;
	const { answer, by } = await requestEvalHostApproval(subject, args, resolved, approvalMode, evalContext, false);
	if (context?.hasUI === false || !context?.ui) {
		const guidance =
			resolved.source === "restriction"
				? `Reason: ${resolved.reason}\nUse an interactive UI to approve access to the restricted folder.`
				: "Set tools.approval.openwiki: allow or use an interactive UI to approve the call.";
		throw new ToolError(`OpenWiki requires approval but no interactive UI is available.\n${guidance}`);
	}
	if (answer === "deny") {
		throw new ToolError(`OpenWiki operation was rejected by ${by === "extension" ? "an extension" : "the user"}.`);
	}
}

const coreSessions = new WeakMap<ToolSession, OpenWikiSession>();

function coreSessionFor(session: ToolSession): OpenWikiSession {
	let core = coreSessions.get(session);
	if (!core) {
		core = createOpenWikiSession();
		coreSessions.set(session, core);
	}
	return core;
}

/**
 * Execute one structured cell in the current project with the usual operation approvals.
 */
export async function runOpenWikiCell(request: OpenWikiCellRequest, evalContext: EvalPreludeContext): Promise<string> {
	const { session, signal } = evalContext;
	signal?.throwIfAborted();
	session.assertEvalExecutionAllowed?.();
	if (!cfgEvalJs.get(session.settings)) {
		throw new ToolError("OpenWiki requires JavaScript Eval. Enable `eval.js` (or PI_JS) to use OpenWiki.");
	}
	if (OPENWIKI_WRITE_OPERATIONS.has(request.op) && session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError("OpenWiki generation changes repository Wiki state and is blocked in read-only plan mode.");
	}
	const sessionAbort = new AbortController();
	const executionSignal = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
	const execution = coreSessionFor(session).execute(request.op, request.input, {
		cwd: session.cwd,
		signal: executionSignal,
		approve: scope => approveOpenWikiScope(scope, { ...evalContext, signal: executionSignal }),
	});
	const result = await (session.trackEvalExecution?.(execution, sessionAbort) ?? execution);
	return JSON.stringify(result, null, 2);
}
