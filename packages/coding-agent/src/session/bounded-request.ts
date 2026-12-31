import { MESSAGE_FRAMING_TOKENS, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	collapsedExchangeNote,
	collapsedToolCall,
	renderCompactionSummaryContext,
	stripThinking,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessageEvent, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	BOUNDED_ATTEMPT,
	dispatchBudgetedPrompt,
	REQUEST_BODY_LIMIT,
	REQUEST_SIZE_EXCEEDED,
	type RequestBudget,
	type UploadMeasurement,
} from "@oh-my-pi/pi-ai/utils/request-budget";
import { logger, stringifyJson } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./agent-session";
import { compressMessages } from "./compress-role";
import {
	clipUserText,
	completeExchange,
	type ContextLimit,
	expendableReply,
	largestAttachment,
	projectReplay,
} from "./context-limit";
import { CostCapError } from "./cost-gate";
import { textContent } from "./transcript/transcript-entry";

type Summarize = (messages: Message[]) => Promise<string | undefined>;
type ReductionReason = { bytes?: number; incremental: boolean; remote?: boolean };

const MIN_CLIP_BYTES = 256;

/** A full replay can elide large inputs to completed calls, never the evidence that they ran. */
async function reduceCompletedInputs(
	messages: Message[],
	excess: number,
	summarize: Summarize,
): Promise<Message[] | undefined> {
	let reduced: Message[] | undefined;
	let saved = 0;
	for (const [index, message] of messages.entries()) {
		if (message.role !== "assistant" || messages[index + 1]?.role !== "toolResult") continue;
		const exchange = completeExchange(messages, index);
		if (!exchange) continue;
		const collapsed = new Set<string>();
		for (const [offset, call] of exchange.ordered.entries()) {
			const size = Buffer.byteLength(stringifyJson(call.arguments) ?? "");
			if (size < 1024) continue;
			const resultIndex = index + 1 + offset;
			const result = messages[resultIndex]!;
			if (result.role !== "toolResult") continue;
			const digest = await summarize([{ ...message, content: [call], providerPayload: undefined }, result]);
			const note = collapsedExchangeNote(call);
			const summary = digest && renderCompactionSummaryContext(digest);
			const text =
				summary && Buffer.byteLength(summary) + Buffer.byteLength(note) < size ? `${note}\n${summary}` : note;
			collapsed.add(call.id);
			reduced ??= messages.slice();
			reduced[resultIndex] = {
				...result,
				providerMetadata: undefined,
				content: [{ type: "text", text }, ...result.content],
			};
			saved += size - Buffer.byteLength(text);
			if (saved >= excess) break;
		}
		if (collapsed.size && reduced) {
			const content = stripThinking(message.content).map(block =>
				block.type === "toolCall" && collapsed.has(block.id) ? collapsedToolCall(block) : block,
			);
			reduced[index] = { ...message, content, providerPayload: undefined };
			if (saved >= excess) break;
		}
	}
	return reduced;
}

/** Summarize whole completed exchanges, leaving the newest turn and any unmatched calls on the wire. */
async function summarizeExchanges(
	messages: Message[],
	start: number,
	summarize: Summarize,
	multipleOnly = false,
): Promise<Message[] | undefined> {
	while (start < messages.length && messages[start]?.role !== "assistant") start++;
	let end = start;
	let previous = start;
	while (end < messages.length) {
		const exchange = completeExchange(messages, end);
		if (!exchange) break;
		previous = end;
		end += exchange.calls.length + 1;
	}
	// A single parallel batch can itself exceed the upload limit.
	if (previous > start) end = previous;
	else if (multipleOnly || end - start <= 2) return;
	const digest = await summarize(messages.slice(start, end));
	if (digest) return messages.toSpliced(start, end - start, summaryMessage(messages[start]!, digest));
}

function summaryMessage({ timestamp }: Message, digest: string): Message {
	return { role: "user", attribution: "agent", content: renderCompactionSummaryContext(digest), timestamp };
}

/** Only the suffix after the last assistant response is safe to edit on an append. */
async function reduceRequest(
	session: AgentSession,
	model: Model,
	context: Context,
	{ bytes, incremental, remote }: ReductionReason,
	summarize: Summarize,
	preserveLastUser: boolean,
	reduceAttachment: (messages: Message[], excess: number) => Promise<Message[] | undefined>,
): Promise<Context | undefined> {
	const start = incremental ? context.messages.findLastIndex(m => m.role === "assistant") + 1 : 0;
	const messages = start ? context.messages.slice(start) : context.messages;
	// A refused upload may already measure below the nominal limit. Its actual margin is unknown.
	const limit = session.settings.maxUploadBytes ?? REQUEST_BODY_LIMIT;
	const excess = bytes === undefined ? 0 : remote ? Math.ceil(bytes / 4) : bytes - limit;

	// A full replay can replace whole exchanges. An append must still answer each outstanding call by ID.
	const lastUser = messages.findLastIndex(m => m.role === "user");
	if (!incremental && lastUser > 0) {
		const prefix = messages.slice(0, lastUser);
		const history = prefix.filter(m => m.role !== "developer");
		if (history.some(m => m.role === "assistant" || m.role === "toolResult")) {
			const summary = await summarize(history);
			if (summary) {
				const reduced: Message[] = prefix.filter(m => m.role === "developer");
				reduced.push(summaryMessage(history[0]!, summary), ...messages.slice(lastUser));
				if (session.agent.tokenizer.countMessages(reduced) < session.agent.tokenizer.countMessages(messages))
					return { ...context, messages: reduced };
			}
		}
	}
	// Opaque replay items can dwarf the visible tool output.
	// Replace completed turns as a group before clipping any individual result.
	const fullReplay =
		!incremental && !remote && bytes !== undefined && !preserveLastUser && model.api === "openai-codex-responses";
	if (fullReplay) {
		const reduced = await summarizeExchanges(messages, lastUser + 1, summarize, true);
		if (reduced) return { ...context, messages: reduced };
	}
	if (!incremental) {
		const reduced = await reduceCompletedInputs(messages, excess, summarize);
		if (reduced) return { ...context, messages: reduced };
	}

	// The last handoff message is the summarizer's focus, not the user's decision.
	const decision = preserveLastUser
		? messages.findLastIndex((message, i) => i < lastUser && message.role === "user")
		: lastUser;

	// Re-measure after reducing tool output and prior replies. A byte estimate (especially for
	// compressed HTTP) is not evidence that any part of the latest instruction must be sacrificed.
	const candidates: {
		index: number;
		message: Extract<Message, { role: "user" | "toolResult" }>;
		text: string;
		size: number;
	}[] = [];
	let largestIndex = 0;
	for (const role of ["toolResult", "user"] as const) {
		if (role === "user" && !incremental) {
			if (candidates.length) break;
			// A short answer can depend on adjacent options even without a question mark.
			const discard = (message: Message, i: number) => {
				const next = messages[i + 1];
				if (i >= decision || message.role !== "assistant" || !expendableReply(message, next)) return false;
				return (
					next?.role !== "user" ||
					Buffer.byteLength(textContent(message.content)) >= MIN_CLIP_BYTES ||
					Buffer.byteLength(textContent(next.content)) >= MIN_CLIP_BYTES
				);
			};
			if (bytes !== undefined && messages.some(discard))
				return { ...context, messages: messages.filter((m, i) => !discard(m, i)) };
			const reduced = await reduceAttachment(messages, excess);
			if (reduced) return { ...context, messages: reduced };
		}
		for (const [index, message] of messages.entries()) {
			if (message.role !== role || (preserveLastUser && index === lastUser)) continue;
			if (!incremental && index === decision) {
				if (candidates.length) break;
				const reduced = await summarizeExchanges(messages, lastUser + 1, summarize);
				if (
					reduced &&
					session.agent.tokenizer.countMessages(reduced) < session.agent.tokenizer.countMessages(messages)
				)
					return { ...context, messages: reduced };
			}
			const text = textContent(message.content, "\n");
			const size = Buffer.byteLength(text);
			if (!size || (bytes !== undefined && size < MIN_CLIP_BYTES)) continue;
			const largest = candidates[largestIndex];
			if (!largest || (largest.message.role === role && size > largest.size)) largestIndex = candidates.length;
			candidates.push({ index, message, text, size });
		}
	}
	// Summarize the largest contributor without promoting user text ahead of expendable tool output.
	const largest = candidates[largestIndex];
	let summary: string | undefined;
	if (largest) {
		const digest = await summarize([largest.message]);
		if (digest) {
			const replacement =
				largest.message.role === "user"
					? `${clipUserText(largest.text, Math.min(1024, Math.floor(largest.text.length / 4)))}\n${renderCompactionSummaryContext(digest)}`
					: digest;
			if (Buffer.byteLength(replacement) < largest.size) {
				summary = replacement;
				candidates.splice(largestIndex, 1);
				candidates.unshift(largest);
			}
		}
	}
	if (bytes === undefined && !summary && !incremental) {
		const replay = projectReplay(messages, session.agent.tokenizer, undefined, false);
		return replay && { ...context, messages: replay };
	}
	let result: Message[] | undefined;
	let saved = 0;
	for (const { index, message, text, size } of candidates) {
		if (!summary && size < MIN_CLIP_BYTES) continue;
		// Spend the soft margin only on old tool output, never on the latest evidence or instructions.
		const target =
			fullReplay && message.role === "toolResult" && index + 1 < messages.length
				? bytes - Math.floor(limit * 0.6)
				: excess;
		const fraction = bytes === undefined ? 0.5 : Math.max(0.01, Math.min(0.75, 1 - (target - saved) / size));
		const replacement = summary ?? clipUserText(text, Math.floor(text.length * fraction));
		summary = undefined;
		const block = { type: "text" as const, text: replacement };
		result ??= context.messages.slice();
		const media = typeof message.content === "string" ? [] : message.content.filter(item => item.type !== "text");
		const content = [block, ...media];
		result[start + index] =
			message.role === "user"
				? { ...message, providerPayload: undefined, richText: undefined, content }
				: { ...message, providerMetadata: undefined, content };
		saved += size - Buffer.byteLength(replacement);
		if (saved >= excess) return { ...context, messages: result };
	}
	if (result && saved > 0) return { ...context, messages: result };
	if (incremental || bytes === undefined) return;
	// Even short calls and results have wire overhead. Use the same action/decision priorities
	// as token recovery, then let the transport remeasure the actual encoding.
	const replay = projectReplay(messages, session.agent.tokenizer, excess / bytes, preserveLastUser);
	return replay && { ...context, messages: replay };
}

/** Fit locally before dispatch. Conversation failures, including size refusals, belong to turn recovery. */
export function streamBoundedRequest(
	session: AgentSession,
	limit: ContextLimit,
	model: Model,
	source: Message[] | undefined,
	initial: Context,
	options: SimpleStreamOptions,
	dispatch: StreamFn,
	fastHandoff = false,
): AssistantMessageEventStream {
	const output = new AssistantMessageEventStream();
	async function run(): Promise<void> {
		let context = initial;
		const codex = model.api === "openai-codex-responses";
		let handoff = codex && source ? limit.handoff : undefined;
		const maxUploadBytes = session.settings.maxUploadBytes ?? REQUEST_BODY_LIMIT;
		const handoffAt = maxUploadBytes - Math.floor(maxUploadBytes / 20);
		let lastOriginalBytes = Infinity;
		let incremental: boolean | undefined;
		let rejectedEncodings: RequestBudget["rejectedEncodings"] = source && codex ? limit.rejectedEncodings : undefined;
		// Never send a failed projection back to the same compressor on each local fitting pass.
		let triedSummary = source ? limit.summaryAttempted : false;
		let recoveredRemote = false;
		let tentative: { original: Context; reason: ReductionReason; upload: UploadMeasurement } | undefined;
		function takeTentativeSummary() {
			const candidate = tentative;
			tentative = undefined;
			return candidate;
		}
		let hasDigest = false;
		async function tryHandoff(): Promise<void> {
			if (!handoff) return;
			const { maxTokens } = handoff;
			handoff = undefined;
			const rebuilt = await output.trackLocalWork(session.handoffForUpload(model, context, options.signal, options));
			if (!rebuilt) return;
			source = rebuilt.messages;
			options.maxTokens = maxTokens;
			context = limit.fit(model, rebuilt, options, session.agent.tokenizer, "main");
			await fitAttachments();
			limit.stageRequest(source, context.messages, options.maxTokens);
		}
		// A file's own projection records whether it was already reduced. Unlike
		// replay history, distinct files may each need a digest, one fit at a time.
		async function reduceAttachment(messages: Message[], excess: number, tokens = false, localOnly = false) {
			const file = largestAttachment(messages);
			if (!file) return;
			const tokenizer = session.agent.tokenizer;
			if (
				source &&
				codex &&
				!localOnly &&
				!file.reduced &&
				(!limit.handoffAttempted || file.index > messages.findLastIndex(m => m.role === "assistant"))
			) {
				const digest = await compressMessages(session, [file.input], options.signal);
				if (digest) {
					const replacement = renderCompactionSummaryContext(digest);
					if (Buffer.byteLength(replacement) < file.size) {
						const reduced = file.replace(replacement);
						if (tokenizer.countMessage(reduced[file.index]!) < tokenizer.countMessage(messages[file.index]!)) {
							hasDigest = true;
							return reduced;
						}
					}
				}
			}
			const size = tokens ? tokenizer.countMessage(file.input) : file.size;
			return file.clip(excess ? excess / Math.max(1, size) : 0.5);
		}
		async function fitAttachments() {
			const pending = source && codex ? limit.pendingFiles : undefined;
			if (!pending || !source || !session.settings.getModelRole("compress")) return;
			const tokenizer = session.agent.tokenizer;
			let messages = pending.messages;
			for (;;) {
				const excess =
					tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS - pending.budget;
				if (excess <= 0) break;
				const reduced = await output.trackLocalWork(reduceAttachment(messages, excess, true));
				if (!reduced) break;
				messages = reduced;
			}
			options.maxTokens = pending.maxTokens;
			context = limit.fit(model, { ...context, messages: source }, options, tokenizer, "main", undefined, messages);
		}
		if (handoff?.due) await tryHandoff();
		if (source && codex && limit.pendingFiles) {
			await fitAttachments();
			limit.stageRequest(source, context.messages, options.maxTokens);
		}
		async function summarize(messages: Message[]) {
			if (fastHandoff || triedSummary) return undefined;
			if (source && limit.handoffAttempted) {
				// A handoff already covered the history. Only a still-oversize, unread input
				// can need its own digest; do not summarize the brief or retry the old work.
				const input = messages[0];
				if (
					messages.length !== 1 ||
					!input ||
					(input.role !== "toolResult" && !(input.role === "user" && input.attribution === "user")) ||
					source.indexOf(input) <= source.findLastIndex(message => message.role === "assistant")
				)
					return undefined;
			}
			triedSummary = true;
			if (source) limit.summaryAttempted = true;
			const digest = await compressMessages(session, messages, options.signal);
			hasDigest = !!digest;
			return digest;
		}
		async function reduce(reason: ReductionReason, upload?: UploadMeasurement, localOnly = false) {
			const tokenizer = session.agent.tokenizer;
			// Only after a measured refusal, drop opaque replay before sacrificing visible evidence.
			if (fastHandoff || (source && codex && limit.handoffAttempted && reason.bytes !== undefined)) {
				// A failed handoff leaves the original history in the main request. Keep the
				// outstanding tool batch intact; only earlier turns have been acted on.
				const last = fastHandoff ? -1 : context.messages.findLastIndex(m => m.role === "assistant");
				let messages: Message[] | undefined;
				for (const [i, message] of context.messages.entries()) {
					if (message.role !== "assistant") continue;
					if (i === last && message.content.some(block => block.type === "toolCall")) break;
					const content = stripThinking(message.content);
					if (content.length !== message.content.length || (fastHandoff && message.providerPayload)) {
						messages ??= context.messages.slice();
						messages[i] = { ...message, content, providerPayload: undefined };
					}
				}
				if (messages) return { ...context, messages };
			}
			for (;;) {
				const alreadyTried = triedSummary;
				hasDigest = false;
				const reduced = await reduceRequest(
					session,
					model,
					context,
					reason,
					summarize,
					!source,
					localOnly ? (messages, excess) => reduceAttachment(messages, excess, false, true) : reduceAttachment,
				);
				if (!reduced) return;
				if (tokenizer.countMessages(reduced.messages) <= tokenizer.countMessages(context.messages)) {
					if (upload && hasDigest) tentative = { original: context, reason, upload };
					return reduced;
				}
				// A shorter digest can cost more tokens. Discard it and fit locally now,
				// using the same one-shot summarizer guard, not another service attempt.
				if (alreadyTried || !triedSummary) return;
			}
		}
		if (source && (limit.failures === 2 || (limit.failures > 2 && !codex && limit.incremental))) {
			const reduced = await output.trackLocalWork(
				reduce({ incremental: !codex && limit.incremental }, codex ? limit.lastUpload : undefined),
			);
			if (reduced) {
				context = reduced;
				limit.stageRequest(source, context.messages, options.maxTokens);
			}
		}
		const httpOnly = codex || !source;
		// Removing repetitive history can increase compressed size. Measure progress on the
		// original body, but keep using upload bytes for admission and the reduction target.
		for (;;) {
			options.signal?.throwIfAborted();
			const candidate = takeTentativeSummary();
			const requestBudget: RequestBudget = {
				httpOnly,
				maxUploadBytes,
				handoffAt: handoff ? handoffAt : undefined,
				attempt: source ? limit.failures : undefined,
				summaryOf: candidate?.upload,
				rejectedEncodings,
			};
			let started: AssistantMessageEvent | undefined;
			let failure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
			let delivered = false;
			try {
				const stream = await dispatch(model, context, {
					...options,
					...(source && BOUNDED_ATTEMPT),
					...(codex && { preferWebsockets: false }),
					requestBudget,
				});
				output.forwardLocalWorkFrom(stream);
				for await (const event of stream) {
					if (!delivered && event.type === "start") {
						started = event;
						continue;
					}
					if (!delivered && requestBudget.rejected && event.type === "error") {
						failure = event;
						break;
					}
					if (!delivered) {
						// A custom transport may not use the shared HTTP or WebSocket sender.
						if (event.type !== "error" && requestBudget.beforePromptDispatch)
							dispatchBudgetedPrompt(requestBudget);
						if (started) output.push(started);
						delivered = true;
					}
					output.push(event);
				}
				if (!requestBudget.rejected || delivered) {
					output.end(await stream.result());
					return;
				}
			} catch (error) {
				if (!requestBudget.rejected || delivered) throw error;
				if (requestBudget.rejected.remote)
					failure = { type: "error", reason: "error", error: createProviderErrorMessage(model, error) };
			} finally {
				rejectedEncodings = requestBudget.rejectedEncodings;
				if (source && codex) {
					limit.rejectedEncodings = rejectedEncodings;
					if (!requestBudget.rejected || requestBudget.rejected.remote) limit.lastUpload = requestBudget.upload;
				}
				if (source) limit.incremental = !codex && requestBudget.incremental === true;
			}
			const rejection = requestBudget.rejected;
			options.signal?.throwIfAborted();
			if (candidate && rejection.ineffectiveSummary) {
				// The compressed digest lost to the original. Fit that original locally,
				// without treating this preflight as a failed send or another summary opportunity.
				context = candidate.original;
				const local = await output.trackLocalWork(reduce(candidate.reason, undefined, true));
				if (!local && candidate.reason.bytes !== undefined) break;
				context = local ?? context;
				if (source) limit.stageRequest(source, context.messages, options.maxTokens);
				continue;
			}
			if (handoff && !rejection.remote && rejection.bytes >= handoffAt) {
				// A local preflight did not consume a service attempt. Remeasure even on a no-op:
				// this time only the hard limit applies, including after an encoding downgrade.
				await tryHandoff();
				continue;
			}
			if (incremental !== rejection.incremental) {
				lastOriginalBytes = Infinity;
				if (!source) triedSummary = false;
			}
			// Only an independent handoff, which has no enclosing turn, retries here.
			if (rejection.remote && (source || recoveredRemote) && failure) {
				output.push(failure);
				return;
			}
			if (rejection.remote) recoveredRemote = true;
			logger.debug("Bounded request: reducing after size refusal", rejection);
			const originalBytes = rejection.originalBytes ?? rejection.bytes;
			const reduced =
				originalBytes < lastOriginalBytes
					? await output.trackLocalWork(reduce(rejection, requestBudget.upload))
					: undefined;
			if (!reduced) {
				if (rejection.remote && failure) {
					output.push(failure);
					return;
				}
				break;
			}
			incremental = rejection.incremental;
			lastOriginalBytes = originalBytes;
			context = reduced;
			if (source) limit.stageRequest(source, reduced.messages, options.maxTokens);
		}
		const error = createProviderErrorMessage(
			model,
			`${REQUEST_SIZE_EXCEEDED} ${maxUploadBytes} bytes even after reduction. Reduce the input or tool definitions.`,
		);
		output.push({ type: "error", reason: "error", error });
	}
	void run().catch(error => {
		if (source && error instanceof CostCapError) session.reportCostCapRefusal(error.refusal);
		output.fail(error);
	});
	return output;
}
