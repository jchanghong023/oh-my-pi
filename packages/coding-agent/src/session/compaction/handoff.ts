/**
 * Handoff document compaction driver (`handoff`).
 *
 * Reads the active model's cached conversation prefix (`requiresWarmPrefix: true`)
 * via a cache-friendly oneshot LLM call so idle compaction fires on the idle
 * timer before prompt-cache expiry. Committing the resulting document as a
 * compaction entry is owned by `SessionMaintenance`.
 */

import * as path from "node:path";
import {
	type Agent,
	type AgentMessage,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { RequestBudget } from "@oh-my-pi/pi-ai/utils/request-budget";
import { assignedHandoffSession } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, prompt, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import { contextHasImages, mapContextImages } from "../../blob-broker/context-images";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import fastHandoffPrompt from "../../fork/prompts/session/fast-handoff.md" with { type: "text" };
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { COMPRESS_OUTPUT_TOKENS } from "../compress-role";
import { ContextLimit, NO_CONTEXT_ROOM } from "../context-limit";
import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "../context-settings";
import { journalCompletion } from "../model-usage-journal";
import type { SessionManager } from "../session-manager";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

function throwIfHandoffAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/**
 * A handoff outlived `compaction.handoffTimeoutSeconds`. A failure, not a cancel, so automatic maintenance
 * moves on to its next method; typed because, unlike a transport timeout, a retry would run as long again.
 */
export class HandoffTimeoutError extends Error {
	constructor(timeoutSeconds: number) {
		super(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
		this.name = "HandoffTimeoutError";
	}
}

function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) throw new HandoffTimeoutError(timeoutSeconds);
}

/** Request snapshot and cancellation owned by the compaction pass. */
export interface HandoffGenerationOptions {
	model: Model;
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	fastHandoff?: boolean;
	/**
	 * The conversation sits between turns and waits for this pass, so a model whose `handoff-session` is
	 * "live" may take the handoff on the conversation's own provider session.
	 */
	betweenTurns?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn(fastHandoff: boolean): StreamFn;
	obfuscator(): SecretObfuscator | undefined;
	thinkingLevel(): ThinkingLevel | undefined;
	sessionId(): string;
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
	/** See `AgentSession.sideRequestOptions`. */
	sideRequestOptions(model: Model, sessionId: string, request?: SimpleStreamOptions): SimpleStreamOptions;
	/** See `AgentSession.prepareConversationRequest`. */
	prepareConversationRequest(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
		handoff: boolean,
	): { context: Context; options: SimpleStreamOptions };
	/** See `AgentSession.releaseSideSession`. */
	releaseSideSession(sessionId: string): void;
}

/** Generates handoff documents with a cache-friendly oneshot LLM call. */
export class SessionHandoff {
	readonly #host: SessionHandoffHost;

	constructor(host: SessionHandoffHost) {
		this.#host = host;
	}

	/**
	 * Generate a handoff document with a oneshot LLM call.
	 *
	 * The request is built through the same pipeline a live turn uses so the
	 * oneshot reads the provider prompt cache the main turn populated. The
	 * caller (SessionMaintenance) commits the returned document as a compaction
	 * entry; this method rewrites no history.
	 *
	 * Auto generation returns undefined for unusable output so maintenance can try its next method.
	 *
	 * On the live session the provider sees a turn this transcript never gets. The transcript wins: later
	 * requests never carry that turn, and a host that opted in rebuilds from their history.
	 */
	async generateDocument(
		customInstructions: string | undefined,
		{
			model,
			signal: cancelSignal,
			messages,
			autoTriggered,
			betweenTurns,
			onAttempt,
			fastHandoff = false,
		}: HandoffGenerationOptions,
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		// Focused handoffs must not silently proceed with history missing from the model's input.
		const focused = this.#host.settings.maxContext && !fastHandoff && !autoTriggered && customInstructions?.trim();
		const requestBudget: RequestBudget | undefined =
			focused && model.api === "openai-codex-responses"
				? { httpOnly: true, maxUploadBytes: this.#host.settings.maxUploadBytes }
				: undefined;
		try {
			throwIfHandoffAborted(cancelSignal);

			const cacheSessionId = this.#host.sessionId();
			const additionalFocus = this.#host.obfuscateTextForProvider(customInstructions);
			const handoffPromptText = fastHandoff
				? prompt.render(fastHandoffPrompt, { additionalFocus })
				: renderHandoffPrompt(additionalFocus);
			const handoffPrompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: handoffPromptText }],
				attribution: "agent",
				timestamp: Date.now(),
			};
			markSideRequestStart(handoffPrompt);
			const handoffSnapshot: AgentMessage[] = [...(messages ?? this.#host.agent.state.messages), handoffPrompt];
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			let history = { messages: await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model) };
			if (fastHandoff && !this.#host.settings.maxContext && contextHasImages(history)) {
				// Let the native transport choose fresh references for inline images.
				// Lazy frames have no local bytes and still need their original reference.
				history = mapContextImages(history, image => {
					if ((!image.url && !image.providerFile) || !image.data || isUnresolvedBlobRef(image.data)) return image;
					const { url: _url, providerFile: _providerFile, ...inline } = image;
					return inline;
				});
			}
			// The live system prompt and request shaping, as the main turn sends them: the handoff is one
			// more turn over the same prefix.
			const onActiveModel = modelsAreEqual(model, this.#host.agent.state.model);
			// The id main turns send, which a host may set apart from the session's own.
			const liveSessionId =
				betweenTurns && onActiveModel && assignedHandoffSession(model) === "live"
					? this.#host.agent.sessionId
					: undefined;
			const requestSessionId = liveSessionId ?? `${cacheSessionId}:side:${Snowflake.next()}`;
			const context = await this.#host.agent.buildSideRequestContext(history.messages, undefined, signal, model);
			const handoffRequest = this.#host.prepareConversationRequest(
				model,
				context,
				this.#host.sideRequestOptions(model, requestSessionId, {
					// Never a main turn, even on the live session: it must not advance the conversation's controls.
					cursorRole: "fork",
					preferWebsockets: false,
					initiatorOverride: "agent",
					signal,
					requestBudget,
				}),
				!focused,
			);
			throwIfHandoffAborted(cancelSignal);
			let handoffText: string;
			try {
				let providerContext = obfuscateProviderContext(this.#host.obfuscator(), handoffRequest.context);
				const streamOptions = handoffRequest.options;
				if (fastHandoff) {
					streamOptions.maxTokens = Math.min(COMPRESS_OUTPUT_TOKENS, model.maxTokens || COMPRESS_OUTPUT_TOKENS);
					// Fit the outgoing copy before core checks it, using the same tokenizer as that preflight.
					if (!this.#host.settings.maxContext) {
						providerContext = new ContextLimit(true).fit(
							model,
							providerContext,
							streamOptions,
							new Tokenizer(model),
							"handoff",
						);
					}
				}
				handoffText = await generateHandoffFromContext(providerContext, model, {
					streamOptions,
					completeImpl: async (requestModel, requestContext, requestOptions) => {
						// Core replaces maxTokens with its native summary cap on every attempt.
						if (fastHandoff) requestOptions.maxTokens = streamOptions.maxTokens;
						const stream = await this.#host.sideStreamFn(fastHandoff)(
							requestModel,
							requestContext,
							requestOptions,
						);
						const message = await stream.result();
						journal?.(message);
						onAttempt?.(message);
						return message;
					},
					telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
					thinkingLevel: this.#host.thinkingLevel(),
					// One more turn over the live conversation: keep its reasoning.
					conversationShaped: onActiveModel,
					liveSession: liveSessionId !== undefined,
				});
			} finally {
				// The live session belongs to the conversation: releasing it could delete the host's copy.
				if (liveSessionId === undefined) this.#host.releaseSideSession(requestSessionId);
			}

			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			const failure = !handoffText?.trim()
				? "no content"
				: !/^## Goal[ \t]*\r?$/m.test(handoffText)
					? "an invalid document"
					: undefined;
			if (failure) {
				logger.warn(`Handoff generation produced ${failure}`, {
					providerSessionId: cacheSessionId,
					autoTriggered: autoTriggered ?? false,
				});
				if (autoTriggered) {
					return undefined;
				}
				throw new Error(`Handoff generation produced ${failure}`);
			}

			if (fastHandoff && !this.#host.agent.tokenizer.checkTokenBudget(handoffText, COMPRESS_OUTPUT_TOKENS).fits) {
				throw new Error(`Fast handoff summary must fit ${COMPRESS_OUTPUT_TOKENS} tokens`);
			}
			if (autoTriggered && cfgCompactionHandoffSaveToDisk.get(this.#host.settings)) {
				const artifactsDir = this.#host.sessionManager.getArtifactsDir();
				if (artifactsDir) {
					const handoffFilePath = path.join(artifactsDir, createHandoffFileName());
					try {
						await Bun.write(handoffFilePath, `${handoffText}\n`);
					} catch (error) {
						logger.warn("Failed to save handoff document to disk", {
							path: handoffFilePath,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				} else {
					logger.debug("Skipping handoff document save because session is not persisted");
				}
			}

			throwIfHandoffAborted(cancelSignal);
			return handoffText;
		} catch (error) {
			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			if (focused && (requestBudget?.rejected || (error instanceof Error && error.message === NO_CONTEXT_ROOM))) {
				throw new Error(
					"Focused handoff needs more room to include the conversation. No handoff was applied; try /compact soft with the same focus.",
					{ cause: error },
				);
			}
			throw error;
		}
	}
}
