import { countContextOverrun, fitOutputTokensToContextWindow, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import {
	type Context,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	type UserContentBlock,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { BOUNDED_ATTEMPT, type RequestBudget } from "@oh-my-pi/pi-ai/utils/request-budget";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger, prompt, stringifyJson } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { getRoleInfo } from "../config/model-roles";
import compressPrompt from "../prompts/session/compress-role.md" with { type: "text" };
import { obfuscateMessages } from "../secrets/message-transform";
import { concreteThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import type { AgentSession } from "./agent-session";
import { ContextLimit, NO_CONTEXT_ROOM } from "./context-limit";
import { journalCompletion } from "./model-usage-journal";
import { cfgProvidersMaxInFlightRequests, validateProviderMaxInFlightRequests } from "./settings";

const ROLE = "compress";
export const COMPRESS_OUTPUT_TOKENS = 4096;
const SYSTEM_PROMPT = [prompt.render(compressPrompt, { fastHandoff: false }).trim()];
const FAST_HANDOFF_PROMPT = [prompt.render(compressPrompt, { fastHandoff: true }).trim()];
const SPLIT_INPUT = Symbol("split compression input");

interface TranscriptPart {
	source: string;
	data: string | ImageContent;
}

function transcriptParts(messages: Message[], vision: boolean): TranscriptPart[] {
	const parts: TranscriptPart[] = [];
	for (const message of messages) {
		const source =
			message.role === "toolResult"
				? `tool result ${message.toolName} (${message.toolCallId}${message.isError ? ", error" : ""})`
				: message.role;
		if (typeof message.content === "string") {
			if (message.content) parts.push({ source, data: message.content });
			continue;
		}
		for (const block of message.content) {
			switch (block.type) {
				case "text":
					if (block.text) parts.push({ source, data: block.text });
					break;
				case "toolCall":
					parts.push({
						source: `tool call ${block.name} (${block.id})`,
						data: stringifyJson(block.arguments) ?? "{}",
					});
					break;
				case "image":
				case "video": {
					const image = block.type === "image" ? block : block.preview;
					if (vision && image?.data) {
						// Use inline source bytes, never another conversation's remote image or upload reference.
						parts.push({ source, data: { type: "image", data: image.data, mimeType: image.mimeType } });
					} else parts.push({ source, data: `[${block.type} unavailable to summarizer]` });
					break;
				}
				case "audio":
					parts.push({ source, data: "[audio unavailable to summarizer]" });
					break;
			}
		}
	}
	return parts;
}

function compressionContext(
	parts: TranscriptPart[],
	previous: string | undefined,
	focus: string | undefined,
	systemPrompt: string[],
): Context {
	const content: UserContentBlock[] = [];
	function append(source: string, data: TranscriptPart["data"]): void {
		content.push({
			type: "text",
			text: JSON.stringify({ source, data: typeof data === "string" ? data : "[image follows]" }),
		});
		if (typeof data !== "string") content.push(data);
	}
	if (focus) append("summary focus", focus);
	if (previous) append("prior summary", previous);
	for (const { source, data } of parts) append(source, data);
	return { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] };
}

/** Split only what did not fit, preserving source labels and the order of the transcript. */
function splitParts(parts: TranscriptPart[]): [TranscriptPart[], TranscriptPart[]] | undefined {
	if (parts.length > 1) {
		const middle = parts.length >>> 1;
		return [parts.slice(0, middle), parts.slice(middle)];
	}
	const [part] = parts;
	if (!part || typeof part.data !== "string") return undefined;
	const text = part.data;
	let middle = text.length >>> 1;
	const code = text.charCodeAt(middle);
	if (code >= 0xdc00 && code <= 0xdfff) middle--;
	if (middle <= 0) return undefined;
	return [[{ source: part.source, data: text.slice(0, middle) }], [{ source: part.source, data: text.slice(middle) }]];
}

/** Summarize a request-local projection without invoking the agent or sharing its transport state. */
export async function compressMessages(
	session: AgentSession,
	messages: Message[],
	signal?: AbortSignal,
	focus?: string,
	fastHandoff = false,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	const { settings, modelRegistry, model: activeModel } = session;
	const selection = settings.getModelRole(ROLE);
	if (!fastHandoff && (!settings.maxContext || !selection)) return undefined;
	if (!activeModel || messages.length === 0) return undefined;
	try {
		let model = activeModel;
		let selectedLevel: ThinkingLevel | undefined;
		if (selection) {
			const activeLocal = activeModel.api === "local-inference";
			const pool =
				activeLocal || cfgOffline.get(settings)
					? modelRegistry.getAvailableForProviders(new Set([activeModel.provider]), "all")
					: modelRegistry.getAvailable("all");
			const accepts = getRoleInfo(ROLE, settings).accepts;
			const resolved = resolveModelRoleValue(selection, pool.filter(accepts), {
				settings,
				matchPreferences: getModelMatchPreferences(settings),
			});
			if (!resolved.model || (activeLocal && resolved.model.api !== "local-inference")) {
				logger.debug("Context compressor unavailable", {
					reason: "No role model within the session's provider policy",
				});
				return undefined;
			}
			model = resolved.model;
			if (resolved.explicitThinkingLevel) selectedLevel = concreteThinkingLevel(resolved.thinkingLevel);
		}
		const authSession = session.sessionId;
		if (!(await modelRegistry.getApiKey(model, authSession, { signal }))) {
			logger.debug("Context compressor unavailable", { reason: "No usable credential", provider: model.provider });
			return undefined;
		}

		const obfuscator = session.obfuscator;
		const source = obfuscator?.obfuscates() ? obfuscateMessages(obfuscator, messages) : messages;
		const parts = transcriptParts(source, model.input.includes("image"));
		if (!parts.length) return undefined;
		const systemPrompt = fastHandoff ? FAST_HANDOFF_PROMPT : SYSTEM_PROMPT;
		if (fastHandoff && focus && obfuscator?.obfuscates()) focus = obfuscator.obfuscate(focus);
		const options: SimpleStreamOptions = {
			signal,
			cacheRetention: "none",
			preferWebsockets: false,
			deltaTunnel: false,
			...(settings.maxContext && BOUNDED_ATTEMPT),
			maxInFlightRequests: validateProviderMaxInFlightRequests(cfgProvidersMaxInFlightRequests.get(settings)),
			fallbacks: [],
		};
		const activeOrigin = URL.parse(activeModel.baseUrl)?.origin;
		const sharedGateway =
			activeOrigin !== undefined && activeOrigin !== "null" && activeOrigin === URL.parse(model.baseUrl)?.origin;
		const limit = sharedGateway && settings.maxContext ? new ContextLimit(settings.maxContext) : undefined;
		const tokenizer = new Tokenizer(model);
		let summary: string | undefined;
		let rejectedEncodings: RequestBudget["rejectedEncodings"];
		let chunks = 0;
		const pending = [parts];
		while (pending.length > 0) {
			signal?.throwIfAborted();
			const current = pending.pop()!;
			const result = await summarize(model, compressionContext(current, summary, focus, systemPrompt));
			if (result === SPLIT_INPUT) {
				const split = splitParts(current);
				if (split) {
					pending.push(split[1], split[0]);
					continue;
				}
			}
			if (result === undefined || result === SPLIT_INPUT) {
				logger.debug("Context compressor unavailable", {
					reason: result === SPLIT_INPUT ? "Input cannot be split further" : "No complete summary",
					provider: model.provider,
				});
				return undefined;
			}
			chunks++;
			summary = obfuscator?.obfuscates() ? obfuscator.obfuscate(result) : result;
		}
		logger.debug("Context compressor completed", { provider: model.provider, model: model.id, chunks });
		return fastHandoff && summary && obfuscator?.obfuscates() ? obfuscator.deobfuscate(summary) : summary;

		async function summarize(model: Model, context: Context): Promise<string | typeof SPLIT_INPUT | undefined> {
			signal?.throwIfAborted();
			const output = Math.min(COMPRESS_OUTPUT_TOKENS, model.maxTokens || COMPRESS_OUTPUT_TOKENS);
			const requestBudget: RequestBudget | undefined = limit ? { httpOnly: true, rejectedEncodings } : undefined;
			const fitted: SimpleStreamOptions = { ...options, maxTokens: output, requestBudget };
			if (limit) {
				try {
					context = limit.fit(model, context, fitted, tokenizer, "side");
				} catch (error) {
					if (error instanceof Error && error.message === NO_CONTEXT_ROOM) return SPLIT_INPUT;
					throw error;
				}
			} else {
				if (countContextOverrun(context, model, tokenizer) !== undefined) return SPLIT_INPUT;
				fitted.maxTokens = fitOutputTokensToContextWindow(model, context, output, tokenizer, true).maxTokens;
			}
			const efforts = getSupportedStandardEfforts(model);
			const defaultEffort = efforts.find(effort => effort !== Effort.Minimal) ?? efforts[0];
			const reasoning = selectedLevel
				? clampThinkingLevelForModel(model, toReasoningEffort(selectedLevel))
				: defaultEffort;
			session.costGate.admit();
			const journal = journalCompletion(session.sessionManager, {
				purpose: "compaction:compress",
				role: ROLE,
				usageOnly: true,
			});
			const inner = streamSimple(model, context, {
				...fitted,
				apiKey: modelRegistry.resolver(model, authSession),
				reasoning,
				disableReasoning: shouldDisableReasoning(selectedLevel),
			});
			void inner.result().then(
				response => {
					if (!requestBudget?.rejected || requestBudget.rejected.remote) journal?.(response);
				},
				() => {},
			);
			const stream = session.costGate.meter(inner);
			for await (const _ of stream) {
			}
			const response = await stream.result();
			signal?.throwIfAborted();
			rejectedEncodings = requestBudget?.rejectedEncodings;
			if (response.stopReason !== "stop") {
				return requestBudget?.rejected ||
					AIError.isContextOverflow(response) ||
					AIError.isPayloadRejection(response)
					? SPLIT_INPUT
					: undefined;
			}
			const text = [];
			for (const block of response.content) {
				if (block.type === "toolCall") return undefined;
				if (block.type === "text") text.push(block.text);
			}
			return text.join("\n").trim() || undefined;
		}
	} catch {
		signal?.throwIfAborted();
		logger.debug("Context compressor unavailable", { reason: "Isolated request failed" });
		return undefined;
	}
}
