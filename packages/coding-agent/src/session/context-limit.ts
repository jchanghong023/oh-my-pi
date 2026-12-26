import {
	countFramingTokens,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	type Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import type { Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import reminder from "../prompts/system/context-limit.md" with { type: "text" };

export const NO_CONTEXT_ROOM = "--max-context: not enough room for instructions, tools and a reply";
export const kImageSizeRetries = Symbol("imageSizeRetries");
const MAX_IMAGE_REDUCTIONS = 3;

/** One session, not one model. Only the wire projection is shortened. */
export class ContextLimit {
	failures = 0;
	imageSizeRetries = 0;
	lastFailure?: string;
	compactionFailed = false;

	constructor(readonly ceiling: number) {}

	reset(): void {
		this.failures = 0;
		this.imageSizeRetries = 0;
		this.lastFailure = undefined;
		this.compactionFailed = false;
	}

	fit(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
		tokenizer: Tokenizer,
		main: boolean,
	): Context & { [kImageSizeRetries]?: number } {
		const window = Math.min(this.ceiling, model.contextWindow || this.ceiling);
		// Local counts don't include every provider's chat template or tokenizer differences.
		const headway = Math.max(OUTPUT_FIT_HEADWAY_TOKENS, Math.ceil(window * 0.05));
		const room = window - countFramingTokens(context, tokenizer) - headway;
		const requested = Math.min(options.maxTokens ?? Infinity, model.maxTokens || window);
		const reserve = Math.min(requested, MIN_FITTED_OUTPUT_TOKENS);
		const { messages } = context;
		const size = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
		const level = main ? Math.max(this.failures, Number(this.compactionFailed)) : 0;
		const divisor = 2 ** Math.min(level, 16);
		let budget = room - reserve;
		if (level) {
			let fixed = 0;
			for (const message of messages) {
				if (message.role === "developer") fixed += tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
			}
			// A clipped user message becomes text-only. Protect it while trying smaller images,
			// then resume normal clipping if even the smallest encoding cannot fit.
			const latest = messages.at(-1);
			if (
				this.imageSizeRetries &&
				this.imageSizeRetries <= MAX_IMAGE_REDUCTIONS &&
				latest?.role === "user" &&
				Array.isArray(latest.content) &&
				latest.content.some(part => part.type === "image")
			) {
				fixed += tokenizer.countMessage(latest) + MESSAGE_FRAMING_TOKENS;
			}
			const history = Math.min(size, budget) - fixed;
			budget = Math.min(budget, fixed + Math.max(512, Math.floor(history / divisor)));
		}
		let input = size;
		if (size > budget) {
			// Never silently truncate a summarizer's source and commit an incomplete summary.
			if (!main || budget <= 0) throw new Error(NO_CONTEXT_ROOM);
			const projected = project(messages, tokenizer, budget);
			context = { ...context, messages: projected };
			input = tokenizer.countMessages(projected) + projected.length * MESSAGE_FRAMING_TOKENS;
		}
		if (input + reserve > room) throw new Error(NO_CONTEXT_ROOM);
		const output = Math.min(room - input, requested);
		options.maxTokens = Math.max(reserve, Math.floor(output / divisor));
		return main && this.imageSizeRetries
			? { ...context, [kImageSizeRetries]: Math.min(this.imageSizeRetries, MAX_IMAGE_REDUCTIONS) }
			: context;
	}
}

export function clipUserText(text: string, length: number): string {
	const half = Math.floor(length / 2);
	return half
		? `${text.slice(0, half).toWellFormed()}\n[... omitted ...]\n${text.slice(-half).toWellFormed()}`
		: "[... omitted ...]";
}

function project(messages: Message[], tokenizer: Tokenizer, budget: number): Message[] {
	const kept = new Map<number, Message>();
	const cost = (message: Message) => tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
	const notice: Message = { role: "developer", content: reminder.trim(), attribution: "agent", timestamp: Date.now() };
	let remaining = budget - cost(notice);
	const users: number[] = [];
	for (const [i, message] of messages.entries()) {
		if (message.role === "developer") {
			kept.set(i, message);
			remaining -= cost(message);
		} else if (message.role === "user") users.push(i);
	}
	if (remaining < MESSAGE_FRAMING_TOKENS) throw new Error(NO_CONTEXT_ROOM);

	// Give both ends a share even when the most recent submission alone is enormous.
	const first = users[0];
	for (let n = users.length - 1; n >= 0; n--) {
		const index = users[n]!;
		const message = messages[index]!;
		if (message.role !== "user") continue;
		const reserved = n > 0 ? Math.min(cost(messages[first!]!), Math.floor(remaining / 2)) : 0;
		const room = remaining - reserved;
		let fitted = message;
		if (cost(message) > room) {
			if (n !== 0 && n !== users.length - 1) continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
			let length = Math.min(text.length, room * 3);
			do {
				fitted = {
					role: "user",
					timestamp: message.timestamp,
					attribution: message.attribution,
					content: clipUserText(text, length),
				};
				length = Math.floor(length / 2);
			} while (length && cost(fitted) > room);
			if (cost(fitted) > room) throw new Error(NO_CONTEXT_ROOM);
		}
		kept.set(index, fitted);
		remaining -= cost(fitted);
	}

	// Honor a short answer's preceding question before spending the rest on tool logs.
	for (const index of users) {
		const question = messages[index - 1];
		if (!kept.has(index) || question?.role !== "assistant" || question.content.some(part => part.type === "toolCall"))
			continue;
		if (cost(question) <= remaining) {
			kept.set(index - 1, question);
			remaining -= cost(question);
		}
	}
	for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
		const message = messages[i]!;
		if (kept.has(i) || message.role !== "assistant") continue;
		const calls = message.content.filter(part => part.type === "toolCall");
		let total = cost(message);
		let end = i + 1;
		while (end < messages.length && messages[end]!.role === "toolResult") {
			total += cost(messages[end++]!);
		}
		if (total > remaining || end - i - 1 !== calls.length) continue;
		if (calls.length) {
			const pending = new Set(calls.map(call => call.id));
			for (let j = i + 1; j < end; j++) {
				const result = messages[j]!;
				if (result.role === "toolResult") pending.delete(result.toolCallId);
			}
			if (pending.size) continue;
		}
		for (let j = i; j < end; j++) kept.set(j, messages[j]!);
		remaining -= total;
	}
	if (!kept.size) throw new Error(NO_CONTEXT_ROOM);
	return [...kept.keys()]
		.sort((a, b) => a - b)
		.map(index => kept.get(index)!)
		.concat(notice);
}
