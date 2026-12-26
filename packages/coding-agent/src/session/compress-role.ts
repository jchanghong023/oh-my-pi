import { countContextOverrun, fitOutputTokensToContextWindow, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	type UserContentBlock,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { REQUEST_BODY_LIMIT, type RequestBudget } from "@oh-my-pi/pi-ai/utils/request-budget";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger, stringifyJson } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { isJchFree } from "../config/jch-free";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { getRoleInfo } from "../config/model-roles";
import compressPrompt from "../prompts/session/compress-role.md" with { type: "text" };
import { obfuscateMessages } from "../secrets/message-transform";
import { concreteThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import type { AgentSession } from "./agent-session";
import { streamFreeModel } from "./free-router";
import { journalCompletion } from "./model-usage-journal";
import { boundedImageBytes, fitBoundedContextImages } from "./provider-image-budget";
import { cfgProvidersMaxInFlightRequests, validateProviderMaxInFlightRequests } from "./settings";

const ROLE = "compress";
const OUTPUT_TOKENS = 4096;
const SYSTEM_PROMPT = [compressPrompt.trim()];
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
	bounded: boolean,
): Context | typeof SPLIT_INPUT {
	const content: UserContentBlock[] = [];
	let bytes = 0;
	function append(source: string, data: TranscriptPart["data"]): boolean {
		if (bounded) {
			// Quick lower bound; the fetch boundary checks the complete serialized provider body.
			bytes += Buffer.byteLength(typeof data === "string" ? data : data.data);
			if (bytes >= REQUEST_BODY_LIMIT) return false;
		}
		content.push({
			type: "text",
			text: JSON.stringify({ source, data: typeof data === "string" ? data : "[image follows]" }),
		});
		if (typeof data !== "string") content.push(data);
		return true;
	}
	if (previous && !append("prior summary", previous)) return SPLIT_INPUT;
	for (const { source, data } of parts) {
		if (!append(source, data)) return SPLIT_INPUT;
	}
	return { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content, timestamp: Date.now() }] };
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
): Promise<string | undefined> {
	signal?.throwIfAborted();
	const { settings, modelRegistry, model: activeModel } = session;
	const selection = settings.getModelRole(ROLE);
	if (!settings.maxContext || !selection || !activeModel || messages.length === 0) return undefined;
	const activeFree = isJchFree(activeModel);
	const activeLocal = activeModel.api === "local-inference";
	const singleProvider = activeFree || activeLocal || cfgOffline.get(settings);
	try {
		const pool = singleProvider
			? modelRegistry.getAvailableForProviders(new Set([activeModel.provider]), "all")
			: modelRegistry.getAvailable("all");
		const accepts = getRoleInfo(ROLE, settings).accepts;
		const resolved = resolveModelRoleValue(selection, pool.filter(accepts), {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		const model = resolved.model;
		if (!model || (activeFree && !isJchFree(model)) || (activeLocal && model.api !== "local-inference")) {
			logger.debug("Context compressor unavailable", {
				reason: "No role model within the session's provider policy",
			});
			return undefined;
		}
		const freeRoute = isJchFree(model);
		const authSession = session.sessionId;
		if (!freeRoute && !(await modelRegistry.getApiKey(model, authSession, { signal }))) {
			logger.debug("Context compressor unavailable", { reason: "No usable credential", provider: model.provider });
			return undefined;
		}

		const obfuscator = session.obfuscator;
		const source = obfuscator?.obfuscates() ? obfuscateMessages(obfuscator, messages) : messages;
		const parts = transcriptParts(source, freeRoute || model.input.includes("image"));
		if (!parts.length) return undefined;
		const selectedLevel = resolved.explicitThinkingLevel ? concreteThinkingLevel(resolved.thinkingLevel) : undefined;
		const options: SimpleStreamOptions = {
			signal,
			cacheRetention: "none",
			preferWebsockets: false,
			deltaTunnel: false,
			maxInFlightRequests: validateProviderMaxInFlightRequests(cfgProvidersMaxInFlightRequests.get(settings)),
			fallbacks: [],
		};
		const tokenizer = freeRoute ? undefined : new Tokenizer(model);
		let summary: string | undefined;
		let chunks = 0;
		const pending = [parts];
		while (pending.length > 0) {
			signal?.throwIfAborted();
			const current = pending.pop()!;
			const context = compressionContext(current, summary, freeRoute);
			let result = context === SPLIT_INPUT ? SPLIT_INPUT : await summarize(model, context);
			if (result === SPLIT_INPUT) {
				const split = splitParts(current);
				if (split) {
					pending.push(split[1], split[0]);
					continue;
				}
				// Keep a lone large image visible, without resending an already-fitted image unchanged.
				const loneImage = freeRoute && typeof current[0]?.data === "object";
				if (loneImage) {
					const imageContext = context === SPLIT_INPUT ? compressionContext(current, summary, false) : context;
					if (imageContext !== SPLIT_INPUT && boundedImageBytes(imageContext, model) > REQUEST_BODY_LIMIT / 2) {
						const fitted = await fitBoundedContextImages(imageContext, model, REQUEST_BODY_LIMIT / 2);
						if (boundedImageBytes(fitted, model)) result = await summarize(model, fitted);
					}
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
		return summary;

		async function summarize(model: Model, context: Context): Promise<string | typeof SPLIT_INPUT | undefined> {
			signal?.throwIfAborted();
			if (tokenizer && countContextOverrun(context, model, tokenizer) !== undefined) return SPLIT_INPUT;
			const budget: RequestBudget | undefined = freeRoute ? { httpOnly: true } : undefined;
			const stream = freeRoute
				? streamFreeModel(
						model,
						context,
						{ ...options, requestBudget: budget },
						{
							registry: modelRegistry,
							settings,
							sessionId: authSession,
							notify: () => {},
							dispatch,
						},
					)
				: dispatch(model, context, options, tokenizer);
			let response: AssistantMessage;
			try {
				for await (const _ of stream) {
				}
				response = await stream.result();
			} catch (error) {
				signal?.throwIfAborted();
				if (budget?.rejected) return budget.rejected.remote ? undefined : SPLIT_INPUT;
				throw error;
			}
			signal?.throwIfAborted();
			if (response.stopReason !== "stop") {
				if (budget?.rejected?.remote) return undefined;
				return budget?.rejected || AIError.isContextOverflow(response) || AIError.isPayloadRejection(response)
					? SPLIT_INPUT
					: undefined;
			}
			const text = [];
			for (const block of response.content) {
				if (block.type === "toolCall") return undefined;
				if (block.type === "text") text.push(block.text);
			}
			return text.join("\n").trim() || undefined;

			function dispatch(
				candidate: Model,
				input: Context,
				attempt: SimpleStreamOptions = {},
				counter = new Tokenizer(candidate),
			) {
				const efforts = getSupportedStandardEfforts(candidate);
				const defaultEffort = efforts.find(effort => effort !== Effort.Minimal) ?? efforts[0];
				const reasoning = selectedLevel
					? clampThinkingLevelForModel(candidate, toReasoningEffort(selectedLevel))
					: defaultEffort;
				const output = Math.min(OUTPUT_TOKENS, candidate.maxTokens || OUTPUT_TOKENS);
				const maxTokens = fitOutputTokensToContextWindow(candidate, input, output, counter).maxTokens;
				session.costGate.admit();
				const journal = journalCompletion(session.sessionManager, {
					purpose: "compaction:compress",
					role: ROLE,
					usageOnly: true,
				});
				const inner = streamSimple(candidate, input, {
					...attempt,
					apiKey: attempt.apiKey ?? modelRegistry.resolver(candidate, authSession),
					reasoning,
					disableReasoning: shouldDisableReasoning(selectedLevel),
					maxTokens,
				});
				void inner.result().then(
					message => {
						if (!budget?.rejected) journal?.(message);
					},
					() => {},
				);
				return session.costGate.meter(inner);
			}
		}
	} catch {
		signal?.throwIfAborted();
		logger.debug("Context compressor unavailable", { reason: "Isolated request failed" });
		return undefined;
	}
}
