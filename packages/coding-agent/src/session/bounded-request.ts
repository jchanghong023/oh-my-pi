import type { StreamFn } from "@oh-my-pi/pi-agent-core";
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
	dispatchBudgetedPrompt,
	REQUEST_BODY_LIMIT,
	REQUEST_SIZE_EXCEEDED,
	type RequestBudget,
} from "@oh-my-pi/pi-ai/utils/request-budget";
import { logger, stringifyJson } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./agent-session";
import { compressMessages } from "./compress-role";
import { clipUserText, completeExchange, type ContextLimit, expendableReply, projectReplay } from "./context-limit";
import { CostCapError } from "./cost-gate";
import { boundedImageBytes, fitBoundedContextImages } from "./provider-image-budget";
import { textContent } from "./transcript/transcript-entry";

type Summarize = (messages: Message[]) => Promise<string | undefined>;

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
	else if (end - start <= 2) return;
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
	{ bytes, incremental, remote }: NonNullable<RequestBudget["rejected"]>,
	summarize: Summarize,
	preserveLastUser: boolean,
): Promise<Context | undefined> {
	const start = incremental ? context.messages.findLastIndex(m => m.role === "assistant") + 1 : 0;
	const part = start ? { ...context, messages: context.messages.slice(start) } : context;
	const { messages } = part;
	// A refused upload may already measure below the nominal limit. Its actual margin is unknown.
	const excess = remote ? Math.ceil(bytes / 4) : bytes - REQUEST_BODY_LIMIT;
	const imageBytes = boundedImageBytes(part, model);
	if (imageBytes > excess) {
		const fitted = await fitBoundedContextImages(part, model, imageBytes - excess);
		if (boundedImageBytes(fitted, model) < imageBytes) {
			return start ? { ...context, messages: context.messages.slice(0, start).concat(fitted.messages) } : fitted;
		}
	}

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
			if (messages.some(discard)) return { ...context, messages: messages.filter((m, i) => !discard(m, i)) };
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
			if (size < MIN_CLIP_BYTES) continue;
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
	let result: Message[] | undefined;
	let saved = 0;
	for (const { index, message, text, size } of candidates) {
		const fraction = Math.max(0.01, Math.min(0.75, 1 - (excess - saved) / size));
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
	if (incremental) return;
	// Even short calls and results have wire overhead. Use the same action/decision priorities
	// as token recovery, then let the transport remeasure the actual encoding.
	const replay = projectReplay(messages, session.agent.tokenizer, excess / bytes, preserveLastUser);
	return replay && { ...context, messages: replay };
}

/** Only retry a locally refused request or a size refusal before generation. Never replay visible output. */
export function streamBoundedRequest(
	session: AgentSession,
	limit: ContextLimit,
	model: Model,
	source: Message[] | undefined,
	initial: Context,
	options: SimpleStreamOptions,
	dispatch: StreamFn,
): AssistantMessageEventStream {
	const output = new AssistantMessageEventStream();
	async function run(): Promise<void> {
		let context = initial;
		let lastOriginalBytes = Infinity;
		let incremental: boolean | undefined;
		let rejectedEncodings: RequestBudget["rejectedEncodings"];
		// Image-only fitting does not consume the chance to summarize text. Never send a failed
		// projection back to the same compressor on each local fitting pass.
		let triedSummary = false;
		let recoveredRemote = false;
		async function summarize(messages: Message[]) {
			if (triedSummary) return undefined;
			triedSummary = true;
			return compressMessages(session, messages, options.signal);
		}
		// Removing repetitive history can increase compressed size. Measure progress on the
		// original body, but keep using upload bytes for admission and the reduction target.
		for (;;) {
			options.signal?.throwIfAborted();
			const requestBudget: RequestBudget = {
				httpOnly: source === undefined || limit.httpOnly,
				rejectedEncodings,
			};
			let started: AssistantMessageEvent | undefined;
			let failure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
			let delivered = false;
			try {
				const stream = await dispatch(model, context, { ...options, requestBudget });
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
						if (event.type !== "error") dispatchBudgetedPrompt(requestBudget);
						if (source) limit.httpOnly = requestBudget.httpOnly;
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
			}
			if (source) limit.httpOnly = requestBudget.httpOnly;
			const rejection = requestBudget.rejected;
			options.signal?.throwIfAborted();
			rejectedEncodings = requestBudget.rejectedEncodings;
			if (incremental !== rejection.incremental) {
				lastOriginalBytes = Infinity;
				triedSummary = false;
			}
			// Only one immediate recovery for a server refusal. Further failures belong to
			// normal turn recovery (backoff, provider errors and cancellation).
			if (rejection.remote && recoveredRemote && failure) {
				output.push(failure);
				return;
			}
			if (rejection.remote) recoveredRemote = true;
			logger.debug("Bounded request: reducing after size refusal", rejection);
			const originalBytes = rejection.originalBytes ?? rejection.bytes;
			const reduced =
				originalBytes < lastOriginalBytes
					? await output.trackLocalWork(
							reduceRequest(session, model, context, rejection, summarize, source === undefined),
						)
					: undefined;
			if (
				!reduced ||
				session.agent.tokenizer.countMessages(reduced.messages) >
					session.agent.tokenizer.countMessages(context.messages)
			) {
				if (rejection.remote && failure) {
					output.push(failure);
					return;
				}
				break;
			}
			incremental = rejection.incremental;
			lastOriginalBytes = originalBytes;
			context = reduced;
			if (source) limit.stageRequest(source, reduced.messages);
		}
		const error = createProviderErrorMessage(
			model,
			`${REQUEST_SIZE_EXCEEDED} ${REQUEST_BODY_LIMIT} bytes even after reduction. Reduce the input or tool definitions.`,
		);
		output.push({ type: "error", reason: "error", error });
	}
	void run().catch(error => {
		if (source && error instanceof CostCapError) session.reportCostCapRefusal(error.refusal);
		output.fail(error);
	});
	return output;
}
