/**
 * The task goal's independent verdict: one tool-less `smol` request reads the
 * goal's original text, the primary's final reply, and the branch's own tool
 * evidence, and answers a strict JSON pass / continue / authorization.
 *
 * The reviewer never acts. A missing model, timeout, abort, failed request, or
 * unparsable answer yields `undefined` — the goal then stays awaiting review
 * rather than being announced complete.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import reviewUserPrompt from "../prompts/goals/task-goal-review-user.md" with { type: "text" };
import supervisorPrompt from "../prompts/goals/task-goal-supervisor.md" with { type: "text" };
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { truncateMiddle } from "../tools/streaming-output";
import { formatSessionHistoryMarkdown, type ToolIOTransform } from "./session-history-format";
import type { SessionEntry } from "./session-entries";
import { completeSideRequest, type SideRequestOptions } from "./side-request";
import type { TaskGoalState, TaskGoalVerdict } from "./task-goal";

/** One verdict is a small JSON object; the cap leaves room for a full continue message. */
const MAX_REVIEW_TOKENS = 900;
/** A review that lands later than this would judge a turn the user has already moved past. */
const REVIEW_TIMEOUT_MS = 30_000;
/** The evidence is bounded so a long turn cannot crowd out the objective or the final reply. */
const MAX_EVIDENCE_BYTES = 16 * 1024;
const MAX_EVIDENCE_LINES = 320;

const CREDENTIAL_REGEXES = CREDENTIAL_PATTERNS.map(pattern => ({
	name: pattern.name,
	regex: new RegExp(pattern.source, `g${pattern.flags ?? ""}`),
}));

/**
 * Tool I/O bound for the reviewer with credentials replaced by stable labels
 * before the formatter cuts anything: a cut through a secret leaves a fragment
 * no later pass can recognize.
 */
const redactEvidence: ToolIOTransform = text => {
	let out = text;
	for (const { name, regex } of CREDENTIAL_REGEXES) {
		regex.lastIndex = 0;
		if (regex.test(out)) out = out.replace(regex, `[${name} redacted]`);
	}
	return out;
};

/** Concatenated visible assistant text, untrimmed; undefined only when nothing visible was said. */
function assistantSurfaceText(message: AssistantMessage): string | undefined {
	let text = "";
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
	}
	return text.trim() ? text : undefined;
}

/** Latest assistant message with visible text: the reply the turn actually ended on, byte for byte. */
function finalReplyOf(branch: readonly SessionEntry[]): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "assistant") continue;
		const text = assistantSurfaceText(message);
		if (text) return text;
	}
	return undefined;
}

/** Index after the goal's own set-version entry; 0 when the version is not on this branch. */
function evidenceStart(branch: readonly SessionEntry[], version: string): number {
	const index = version ? branch.findIndex(entry => entry.id === version) : -1;
	return index >= 0 ? index + 1 : 0;
}

/**
 * Deliverable evidence since the goal was set: assistant tool calls and their
 * results, with assistant prose stripped (the final reply is sent once,
 * verbatim) and every user turn left out (a prior continuation or catalyst is
 * not evidence). Raw message entries before a compaction stay on the branch,
 * so a compacted turn's tool evidence is still read rather than its summary.
 */
function collectEvidence(branch: readonly SessionEntry[], start: number): AgentMessage[] {
	const evidence: AgentMessage[] = [];
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role === "toolResult") {
			evidence.push(message);
			continue;
		}
		if (message.role !== "assistant") continue;
		const toolCalls = message.content.filter(block => block.type === "toolCall");
		if (toolCalls.length > 0) evidence.push({ ...message, content: toolCalls });
	}
	return evidence;
}

/** Bounded, redacted markdown of the branch's tool evidence; empty when there is none. */
function renderEvidence(branch: readonly SessionEntry[], start: number): string {
	const evidence = collectEvidence(branch, start);
	if (evidence.length === 0) return "";
	const markdown = formatSessionHistoryMarkdown(evidence, {
		includeToolIntent: true,
		expandToolIO: true,
		expandEditDiffs: true,
		transformExpandedToolIO: redactEvidence,
	}).trim();
	if (!markdown) return "";
	return truncateMiddle(markdown, { maxBytes: MAX_EVIDENCE_BYTES, maxLines: MAX_EVIDENCE_LINES }).content;
}

function renderReviewPrompt(objective: string, finalReply: string, evidence: string): string {
	return prompt.render(reviewUserPrompt, {
		objective,
		finalReply,
		evidence: evidence || "(none)",
	});
}

/**
 * Strict verdict parse: one JSON object whose `kind` is exactly `pass`,
 * `continue`, or `authorization`; `continue` also needs a non-blank message.
 * Fences, prose around the object, unknown kinds, and blank messages yield
 * `undefined`, which the supervisor treats as no verdict.
 */
function parseTaskGoalVerdict(text: string | undefined): TaskGoalVerdict | undefined {
	if (!text) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.trim());
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	if (parsed.kind === "pass") return { kind: "pass" };
	if (parsed.kind === "authorization") return { kind: "authorization" };
	if (parsed.kind !== "continue" || typeof parsed.message !== "string") return undefined;
	const message = parsed.message.trim();
	return message ? { kind: "continue", message } : undefined;
}

/**
 * Reviews one finished turn of `state`'s goal from the current branch. Sends a
 * tool-free request to the `smol` role only (one attempted model, no fallback
 * chain walk, no other role). Resolves `undefined` whenever no trustworthy
 * verdict exists: no final reply, no usable model, aborted or timed-out await,
 * request failure, or invalid JSON.
 */
export async function reviewTaskGoal(
	options: SideRequestOptions,
	branch: readonly SessionEntry[],
	state: TaskGoalState,
	signal: AbortSignal,
): Promise<TaskGoalVerdict | undefined> {
	if (signal.aborted) return undefined;
	const finalReply = finalReplyOf(branch);
	if (!finalReply) return undefined;

	const evidence = renderEvidence(branch, evidenceStart(branch, state.version));
	const prompt = renderReviewPrompt(state.objective, finalReply, evidence);
	const sessionId = options.sessionId();
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) controller.abort();
	const timer = setTimeout(onAbort, REVIEW_TIMEOUT_MS);
	try {
		const response = await withCredentialRedaction(
			isSecretsScannerEnabled(cfgSecretsEnabled.get(options.settings)),
			() =>
				completeSideRequest(
					options,
					{
						role: "smol",
						systemPrompt: supervisorPrompt,
						prompt,
						maxTokens: MAX_REVIEW_TOKENS,
						temperature: 0,
						routingSessionId: `${sessionId || "session"}-task-goal-review`,
						oneshotKind: "task_goal_review",
						// A verdict is not decorative: one attempt only, so the role's chain cannot add
						// hidden retries (or a differently configured model) behind the user's back.
						maxAttempts: 1,
						// A local primary stays on-device even when its review fails.
						localBoundary: true,
					},
					controller.signal,
				),
		);
		if (!response) return undefined;
		if (controller.signal.aborted) return undefined;
		return parseTaskGoalVerdict(extractTextContent(response));
	} catch (error) {
		if (!controller.signal.aborted) {
			logger.debug("task goal review failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return undefined;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}
