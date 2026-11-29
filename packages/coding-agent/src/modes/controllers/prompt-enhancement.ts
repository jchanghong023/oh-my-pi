import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Message, type Model, streamSimple, type UserMessage } from "@oh-my-pi/pi-ai";
import { isCompanyOffline, sanitizeText } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import type { ModelRegistry } from "../../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../../config/model-resolver";
import { formatModelRoleAlias, providerRoleCandidatePool, roleCandidatePool } from "../../config/model-roles";
import type { Settings } from "../../config/settings";
import enhancementPrompt from "../../prompts/system/prompt-enhancement.md" with { type: "text" };
import { operatorTitleText } from "../../session/messages";

const HISTORY_TURNS = 2;
const HISTORY_TOKENS = 2048;

/** Session facts prompt enhancement reads; narrower than the full view surface for testability. */
export interface PromptEnhancementSession {
	readonly settings: Settings;
	readonly modelRegistry: Pick<
		ModelRegistry,
		"getAvailable" | "getAll" | "getError" | "getAvailableForProviders" | "resolver"
	>;
	readonly messages: AgentMessage[];
	readonly sessionId: string;
	readonly model: Model | undefined;
}

/** Why a draft cannot be rewritten, or `ok` when it can. */
export type PromptEnhancementGate =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: "empty" | "attachments" };

/** Attachments are excluded: a rewrite could drop or renumber their markers. */
export function canOptimizePrompt(draft: string, attachmentCount: number): PromptEnhancementGate {
	if (!draft.trim()) return { ok: false, reason: "empty" };
	if (attachmentCount > 0) return { ok: false, reason: "attachments" };
	return { ok: true };
}

/** Validate one completion before it can replace the draft. */
export function finalizeEnhancementResponse(response: AssistantMessage): string {
	if (response.stopReason !== "stop") {
		throw new Error(
			response.stopReason === "length"
				? "The model truncated its rewrite."
				: "The model did not complete the rewrite.",
		);
	}
	const text = sanitizeText(textContent(response.content).replaceAll("\r\n", "\n"));
	if (!text.trim()) throw new Error("The model returned an empty rewrite.");
	return text;
}

function textContent(content: UserMessage["content"] | AssistantMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Keep the recent end of an oversized message without splitting a surrogate pair. */
function historyTail(text: string, tokenizer: Tokenizer, budget: number): string {
	let start = 0;
	let end = text.length;
	while (start < end) {
		const middle = start + Math.floor((end - start) / 2);
		if (tokenizer.checkTokenBudget(text.slice(middle).toWellFormed(), budget).fits) end = middle;
		else start = middle + 1;
	}
	return text.slice(start).toWellFormed();
}

function recentHistory(session: PromptEnhancementSession, tokenizer: Tokenizer): Message[] {
	const source = session.messages;
	const history: Message[] = [];
	let turns = 0;
	let budget = HISTORY_TOKENS;
	for (let i = source.length - 1; i >= 0 && turns < HISTORY_TURNS && budget > 0; i--) {
		const message = source[i];
		const assistant = message.role === "assistant" ? message : undefined;
		const userText =
			message.role === "user"
				? message.synthetic || message.attribution === "agent"
					? undefined
					: textContent(message.content)
				: message.role === "custom" && !message.excludeFromContext
					? operatorTitleText(message)
					: undefined;
		if (!assistant && userText === undefined) continue;
		if (!assistant) turns++;
		let text = assistant ? textContent(assistant.content) : (userText ?? "");
		if (!text.trim()) continue;
		const tokens = tokenizer.countTokens(text, "strict");
		if (tokens > budget) text = historyTail(text, tokenizer, budget);
		budget -= tokens;
		if (!text.trim()) continue;
		history.push(
			assistant
				? {
						role: "assistant",
						content: [{ type: "text", text }],
						api: assistant.api,
						provider: assistant.provider,
						model: assistant.model,
						usage: assistant.usage,
						stopReason: "stop",
						timestamp: assistant.timestamp,
					}
				: { role: "user", content: text, timestamp: message.timestamp },
		);
	}
	return history.reverse();
}

/** Both model-offline and company intranet mode restrict drafts to the viewed provider. */
function isOfflineRestricted(settings: Settings): boolean {
	return cfgOffline.get(settings) || isCompanyOffline();
}

/**
 * Resolve the lightweight model used for a rewrite. Intranet mode never leaves
 * the viewed session's provider, so the draft cannot reach a public provider.
 */
export function selectEnhancementModel(session: PromptEnhancementSession): Model | undefined {
	const settings = session.settings;
	let pool: Model[];
	if (isOfflineRestricted(settings)) {
		// Without a viewed model there is no provider to match; the global pool
		// would let an intranet draft reach a public provider.
		if (!session.model) return undefined;
		pool = providerRoleCandidatePool("smol", settings, session.modelRegistry, session.model.provider);
	} else {
		pool = roleCandidatePool("smol", settings, session.modelRegistry);
	}
	const { model } = resolveModelRoleValue(formatModelRoleAlias("smol"), pool, {
		settings,
		matchPreferences: getModelMatchPreferences(settings),
	});
	return model;
}

/**
 * Rewrite one draft with the session's lightweight model. History is context
 * for resolving references only; the draft stays the message being rewritten.
 */
export async function enhancePrompt(
	session: PromptEnhancementSession,
	draft: string,
	signal: AbortSignal,
	metadataForProvider?: (provider: string) => Record<string, unknown> | undefined,
): Promise<string> {
	const { model: activeModel, settings } = session;
	const model = selectEnhancementModel(session);
	if (!model) {
		if (!isOfflineRestricted(settings)) throw new Error("No lightweight model is available for prompt enhancement.");
		throw new Error(
			activeModel
				? `No ${activeModel.provider} model is available for offline prompt optimization.`
				: "Offline prompt optimization requires a current session model.",
		);
	}

	const messages = recentHistory(session, new Tokenizer(model));
	messages.push({ role: "user", content: draft, timestamp: Date.now() });
	const stream = streamSimple(
		model,
		{ systemPrompt: [enhancementPrompt], messages },
		{
			apiKey: session.modelRegistry.resolver(model, session.sessionId),
			metadata: metadataForProvider?.(model.provider),
			disableReasoning: true,
			cacheRetention: "none",
			signal,
		},
	);
	for await (const _event of stream) {
		// Drain the stream without displaying or retaining deltas.
	}
	return finalizeEnhancementResponse(await stream.result());
}
