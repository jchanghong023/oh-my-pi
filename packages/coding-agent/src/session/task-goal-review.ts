import { randomUUID } from "node:crypto";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { isRecord, logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import reviewUserPrompt from "../prompts/goals/task-goal-review-user.md" with { type: "text" };
import supervisorPrompt from "../prompts/goals/task-goal-supervisor.md" with { type: "text" };
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { completeSideRequest, type SideRequestOptions } from "./side-request";
import type { TaskGoalVerdict } from "./task-goal";

const MAX_REVIEW_TOKENS = 900;
const REVIEW_TIMEOUT_MS = 30_000;

function verdictFromParsed(parsed: unknown): TaskGoalVerdict | undefined {
	if (!isRecord(parsed)) return undefined;
	if (parsed.kind === "pass") return { kind: "pass" };
	if (parsed.kind === "authorization") return { kind: "authorization" };
	// Pending and invalid responses both leave the goal awaiting review.
	if (parsed.kind !== "continue" || typeof parsed.message !== "string") return undefined;
	const message = parsed.message.trim();
	return message ? { kind: "continue", message } : undefined;
}

/** Recover a single top-level object from prose or fences, with no competing or unbalanced objects. */
function extractSoleBalancedObject(text: string): string | undefined {
	let objectDepth = 0;
	let arrayDepth = 0;
	let objectStart = -1;
	let objectEnd = -1;
	let stringStart = -1;
	let seenKind = false;
	let seenMessage = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index]!;
		if (stringStart !== -1) {
			if (char === "\\") {
				index++;
				continue;
			}
			if (char !== '"') continue;
			const start = stringStart;
			stringStart = -1;
			if (objectDepth !== 1) continue;

			// JSON.parse keeps only the last value. Check decoded keys before that loss.
			let next = index + 1;
			while (next < text.length && /\s/.test(text[next]!)) next++;
			if (text[next] !== ":") continue;
			const key: unknown = JSON.parse(text.slice(start, index + 1));
			if (key === "kind") {
				if (seenKind) return undefined;
				seenKind = true;
			} else if (key === "message") {
				if (seenMessage) return undefined;
				seenMessage = true;
			}
			continue;
		}
		if (char === '"') {
			stringStart = index;
		} else if (char === "{") {
			if (objectDepth === 0) {
				if (objectEnd !== -1 || arrayDepth !== 0) return undefined;
				objectStart = index;
			}
			objectDepth++;
		} else if (char === "}") {
			if (objectDepth === 0) return undefined;
			if (--objectDepth === 0) objectEnd = index + 1;
		} else if (char === "[") {
			if (objectDepth === 0) arrayDepth++;
		} else if (char === "]") {
			if (objectDepth === 0) {
				if (arrayDepth === 0) return undefined;
				arrayDepth--;
			}
		}
	}
	if (stringStart !== -1 || objectDepth !== 0 || arrayDepth !== 0 || objectEnd === -1) return undefined;
	return text.slice(objectStart, objectEnd);
}

function parseTaskGoalVerdict(text: string | undefined): TaskGoalVerdict | undefined {
	if (!text?.trim()) return undefined;
	try {
		const extracted = extractSoleBalancedObject(text);
		return extracted ? verdictFromParsed(JSON.parse(extracted)) : undefined;
	} catch {
		return undefined;
	}
}

/** Judge only the agent's report against the objective; no usable verdict leaves the goal pending. */
export async function reviewTaskGoal(
	options: SideRequestOptions,
	objective: string,
	finalReply: string | undefined,
	signal: AbortSignal,
): Promise<TaskGoalVerdict | undefined> {
	if (signal.aborted || !finalReply?.trim()) return undefined;

	const timeout = new AbortController();
	const reviewSignal = AbortSignal.any([signal, timeout.signal]);
	const timer = setTimeout(() => timeout.abort(), REVIEW_TIMEOUT_MS);
	try {
		// Mint boundaries after the input exists; tag-like text within either section is literal.
		const nonce = randomUUID().replaceAll("-", "").slice(0, 12);
		const promptText = prompt.render(reviewUserPrompt, { objective, finalReply, nonce });
		const response = await untilAborted(reviewSignal, () =>
			withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(options.settings)), () =>
				completeSideRequest(
					options,
					{
						role: "smol",
						systemPrompt: supervisorPrompt,
						prompt: promptText,
						maxTokens: MAX_REVIEW_TOKENS,
						temperature: 0,
						routingSessionId: `${options.sessionId() || "session"}-task-goal-review`,
						oneshotKind: "task_goal_review",
						maxAttempts: 1,
						localBoundary: true,
					},
					reviewSignal,
				),
			),
		);
		if (!response || reviewSignal.aborted) return undefined;
		return parseTaskGoalVerdict(extractTextContent(response));
	} catch (error) {
		if (!reviewSignal.aborted) {
			logger.debug("task goal review failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}
