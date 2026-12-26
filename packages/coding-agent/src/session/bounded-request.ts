import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { renderCompactionSummaryContext } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessageEvent, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	dispatchBudgetedPrompt,
	REQUEST_BODY_LIMIT,
	REQUEST_SIZE_EXCEEDED,
	type RequestBudget,
} from "@oh-my-pi/pi-ai/utils/request-budget";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./agent-session";
import { compressMessages } from "./compress-role";
import { clipUserText, type ContextLimit } from "./context-limit";
import { boundedImageBytes, fitBoundedContextImages } from "./provider-image-budget";

/** Only the suffix after the last assistant response is safe to edit on an append. */
async function reduceRequest(
	session: AgentSession,
	model: Model,
	context: Context,
	{ bytes, incremental, remote }: NonNullable<RequestBudget["rejected"]>,
	summarize: (messages: Message[]) => Promise<string | undefined>,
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
		const history = messages.slice(0, lastUser).filter(m => m.role !== "developer");
		if (history.some(message => message.role === "assistant" || message.role === "toolResult")) {
			const summary = await summarize(history);
			if (summary) {
				const digest: Message = {
					role: "user",
					attribution: "agent",
					content: renderCompactionSummaryContext(summary),
					timestamp: history[0]!.timestamp,
				};
				const reduced = [
					...messages.slice(0, lastUser).filter(m => m.role === "developer"),
					digest,
					...messages.slice(lastUser),
				];
				if (session.agent.tokenizer.countMessages(reduced) < session.agent.tokenizer.countMessages(messages))
					return { ...context, messages: reduced };
			}
		}
	}
	// A handoff can clip plain assistant replies without altering tool exchanges or the current request.
	const result = context.messages.slice();
	let saved = 0;
	const roles = preserveLastUser ? (["assistant", "toolResult", "user"] as const) : (["toolResult", "user"] as const);
	for (const role of roles) {
		for (const [index, message] of messages.entries()) {
			if (message.role !== role || (preserveLastUser && index === lastUser)) continue;
			if (message.role === "assistant" && message.content.some(block => block.type !== "text")) continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			const size = Buffer.byteLength(text);
			if (size < (message.role === "assistant" ? 1024 : 256)) continue;
			let replacement: string | undefined;
			const digest = await summarize([message]);
			if (digest) {
				replacement =
					message.role === "user"
						? `${clipUserText(text, Math.min(1024, Math.floor(text.length / 4)))}\n${renderCompactionSummaryContext(digest)}`
						: digest;
			}
			if (!replacement || Buffer.byteLength(replacement) >= size) {
				const fraction = Math.max(0.01, Math.min(0.75, 1 - (excess - saved) / size));
				replacement = clipUserText(text, Math.floor(text.length * fraction));
			}
			const block = { type: "text" as const, text: replacement };
			if (message.role === "assistant") {
				result[start + index] = { ...message, content: [block] };
			} else {
				const media =
					typeof message.content === "string" ? [] : message.content.filter(item => item.type !== "text");
				const content = [block, ...media];
				result[start + index] =
					message.role === "user"
						? { ...message, providerPayload: undefined, richText: undefined, content }
						: { ...message, providerMetadata: undefined, content };
			}
			saved += size - Buffer.byteLength(replacement);
			if (saved >= excess) return { ...context, messages: result };
		}
	}
	if (saved > 0) return { ...context, messages: result };
	if (!incremental && lastUser > 0) {
		const firstUser = messages.findIndex(item => item.role === "user");
		const latestRequest = preserveLastUser
			? messages.findLastIndex((message, i) => i < lastUser && message.role === "user")
			: -1;
		const question = messages[latestRequest - 1];
		const keepQuestion = question?.role === "assistant" && question.content.every(block => block.type === "text");
		const kept = messages.filter(
			(m, i) =>
				i >= lastUser ||
				m.role === "developer" ||
				i === firstUser ||
				i === latestRequest ||
				(keepQuestion && m === question),
		);
		if (kept.length < messages.length) return { ...context, messages: kept };
	}
	return undefined;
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
		let lastBytes = Infinity;
		let incremental: boolean | undefined;
		// Image-only fitting does not consume the chance to summarize text. Never send a failed
		// projection back to the same compressor on each local fitting pass.
		let triedSummary = false;
		let recoveredRemote = false;
		async function summarize(messages: Message[]) {
			if (triedSummary) return undefined;
			triedSummary = true;
			return compressMessages(session, messages, options.signal);
		}
		for (let attempt = 0; attempt < 8; attempt++) {
			options.signal?.throwIfAborted();
			const requestBudget: RequestBudget = { httpOnly: source === undefined || limit.httpOnly };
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
			if (incremental !== rejection.incremental) {
				lastBytes = Infinity;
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
			const reduced =
				rejection.bytes < lastBytes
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
			lastBytes = rejection.bytes;
			context = reduced;
			if (source) limit.stageRequest(source, reduced.messages);
		}
		const error = createProviderErrorMessage(
			model,
			`${REQUEST_SIZE_EXCEEDED} ${REQUEST_BODY_LIMIT} bytes even after reduction. Reduce the input or tool definitions.`,
		);
		output.push({ type: "error", reason: "error", error });
	}
	void run().catch(error => output.fail(error));
	return output;
}
