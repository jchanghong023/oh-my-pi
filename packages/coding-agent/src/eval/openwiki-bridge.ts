/**
 * Thin in-process route for the manual OpenWiki skill.
 *
 * The eval tool forwards only an explicit `openwiki({op,input})` cell here;
 * ordinary JavaScript and Python cells are untouched and keep their normal
 * backend. The invocation is authorized by the user's current `/skill:openwiki`
 * message through AgentSession metadata, and the repository root comes only
 * from that message's `--repo` argument (or the session cwd).
 */
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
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
import { isOpenWikiOperation } from "../openwiki/activation";
import {
	createOpenWikiSession,
	OPENWIKI_WRITE_OPERATIONS,
	type OpenWikiApprovalScope,
	type OpenWikiSession,
} from "../openwiki/core";
import { cfgEvalJs } from "./settings";

interface OpenWikiApprovalSubject {
	readonly name: string;
	readonly approval: { readonly tier: "read" | "write" };
	readonly approvalCacheTargets?: (args: unknown) => string[];
}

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
	if (!isRecord(parsed) || typeof parsed.op !== "string" || !isOpenWikiOperation(parsed.op)) return undefined;
	const input = parsed.input ?? {};
	if (!isRecord(input)) return undefined;
	return { op: parsed.op, input };
}

export interface OpenWikiInvocation {
	readonly root: string;
}

async function approveOpenWikiScope(
	session: ToolSession,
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
 * Execute one structured cell against the pinned Core session. Eval supplies only the
 * invocation authorized by the current `/skill:openwiki` turn; that guard runs before any
 * Core call. Page content travels as `markdown` in `openwiki_submit_page`; Core writes only
 * the assigned page inside its existing checkout mutation.
 */
export async function runOpenWikiCell(
	session: ToolSession,
	invocation: OpenWikiInvocation,
	request: OpenWikiCellRequest,
	signal: AbortSignal | undefined,
	context?: AgentToolContext,
): Promise<string> {
	if (!cfgEvalJs.get(session.settings)) {
		throw new ToolError(
			"OpenWiki requires JavaScript Eval. Enable `eval.js` (or PI_JS) and invoke `/skill:openwiki` again; no Bash or other tool can substitute for the in-process bridge.",
		);
	}
	if (OPENWIKI_WRITE_OPERATIONS.has(request.op) && session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError("OpenWiki generation changes repository Wiki state and is blocked in read-only plan mode.");
	}
	const input = request.input;
	const result = await coreSessionFor(session).execute(request.op, input, {
		cwd: invocation.root,
		signal,
		approve: scope => approveOpenWikiScope(session, scope, context, signal),
	});
	return JSON.stringify(result, null, 2);
}
