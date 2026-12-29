import {
	countFramingTokens,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	type Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { collapsedExchangeNote, collapsedToolCall } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Message, Model, SimpleStreamOptions, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import reminder from "../prompts/system/context-limit.md" with { type: "text" };
import { assistantTurnProducedOutput } from "./messages";
import { textContent } from "./transcript/transcript-entry";

export const NO_CONTEXT_ROOM = "--max-context: not enough room for instructions, tools and a reply";
export const kStreamResumeReminder = Symbol("stream-resume-reminder");
export const kBoundedAnswerReminder = Symbol("bounded-answer-reminder");

interface ReducedHistory {
	source: Message[];
	sent: Message[];
	notice?: Message;
}

/** The loop can still hold the reminder in its own copy after the live session removes it. */
function withoutExpiredBoundedAnswerReminder(messages: Message[]): Message[] {
	const lastReminder = messages.findLastIndex(message => kBoundedAnswerReminder in message);
	if (lastReminder < 0) return messages;
	for (let i = lastReminder + 1; i < messages.length; i++) {
		const message = messages[i]!;
		if (
			message.role === "user" ||
			(message.role === "assistant" &&
				(message.stopReason === "stop" || message.stopReason === "toolUse") &&
				assistantTurnProducedOutput(message))
		) {
			return messages.filter(message => !(kBoundedAnswerReminder in message));
		}
	}
	return messages;
}

/** One session, not one model. Only the wire projection is shortened. */
export class ContextLimit {
	failures = 0;
	lastFailure?: string;
	compactionFailed = false;
	httpOnly = false;
	#accepted?: ReducedHistory;
	#pending?: ReducedHistory;

	constructor(readonly ceiling: number) {}

	clearHistory(resetTransport = false): void {
		if (resetTransport) this.httpOnly = false;
		this.#accepted = this.#pending = undefined;
	}

	/** Keep the accepted reduction when its temporary continuation instruction expires. */
	removeBoundedAnswerReminder(): void {
		for (const history of [this.#accepted, this.#pending]) {
			if (!history) continue;
			history.source = history.source.filter(message => !(kBoundedAnswerReminder in message));
			history.sent = history.sent.filter(message => !(kBoundedAnswerReminder in message));
		}
	}

	/** Commit only on a successful assistant turn, just like a token-budget reduction. */
	stageRequest(source: Message[], sent: Message[]): void {
		const notice = this.#pending?.notice ?? this.#accepted?.notice;
		const normalized = withoutExpiredBoundedAnswerReminder(source);
		this.#pending = {
			source: normalized === source ? source.slice() : normalized,
			sent,
			notice: notice && sent.includes(notice) ? notice : undefined,
		};
	}

	accept(): void {
		if (this.#pending) this.#accepted = this.#pending;
		this.reset();
	}

	reset(): void {
		this.#pending = undefined;
		this.failures = 0;
		this.lastFailure = undefined;
		this.compactionFailed = false;
	}

	fit(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
		tokenizer: Tokenizer,
		mode: "main" | "side" | "handoff",
	): Context {
		const main = mode === "main";
		const window = Math.min(this.ceiling, model.contextWindow || this.ceiling);
		// Local counts don't include every provider's chat template or tokenizer differences.
		const headway = Math.max(OUTPUT_FIT_HEADWAY_TOKENS, Math.ceil(window * 0.05));
		const room = window - countFramingTokens(context, tokenizer) - headway;
		const requested = Math.min(options.maxTokens ?? Infinity, model.maxTokens || window);
		const reserve = Math.min(requested, MIN_FITTED_OUTPUT_TOKENS);
		const source = withoutExpiredBoundedAnswerReminder(context.messages);
		let messages = source;
		if (main) {
			this.#pending = undefined;
			const prior = this.#accepted;
			if (prior) {
				// Only append to an unchanged source. Never replay stale content after a rewrite.
				if (
					source.length >= prior.source.length &&
					prior.source.every((m, i) => m === source[i] || Bun.deepEquals(m, source[i]))
				) {
					messages = prior.sent.slice();
					for (let i = prior.source.length; i < source.length; i++) messages.push(source[i]!);
				} else {
					this.#accepted = undefined;
				}
			}
		}
		const latestReminder = messages.findLastIndex(message => kStreamResumeReminder in message);
		if (latestReminder > 0 && messages.some((message, i) => i < latestReminder && kStreamResumeReminder in message)) {
			messages = messages.filter((message, i) => i === latestReminder || !(kStreamResumeReminder in message));
		}
		const size = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
		const level = main ? Math.max(this.failures, Number(this.compactionFailed)) : 0;
		const divisor = 2 ** Math.min(level, 16);
		let budget = room - reserve;
		if (level) {
			let fixed = 0;
			for (const message of messages) {
				if (message.role === "developer") fixed += tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
			}
			const history = Math.min(size, budget) - fixed;
			budget = Math.min(budget, fixed + Math.max(512, Math.floor(history / divisor)));
		}
		let input = size;
		if (size > budget) {
			// A summarizer with its own source slicing must re-plan rather than lose material here.
			if (mode === "side" || budget <= 0) throw new Error(NO_CONTEXT_ROOM);
			const notice =
				(main ? this.#accepted?.notice : undefined) ??
				({
					role: "developer",
					content: reminder.trim(),
					attribution: "agent",
					timestamp: Date.now(),
				} satisfies Message);
			messages = project(messages, tokenizer, budget, room - reserve, notice, mode === "handoff");
			input = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
			if (main && (level || this.#accepted)) this.#pending = { source: source.slice(), sent: messages, notice };
		}
		if (input + reserve > room) throw new Error(NO_CONTEXT_ROOM);
		const output = Math.min(room - input, requested);
		options.maxTokens = Math.max(reserve, Math.floor(output / divisor));
		return messages === context.messages ? context : { ...context, messages };
	}
}

export function clipUserText(text: string, length: number): string {
	const half = Math.floor(length / 2);
	return half
		? `${text.slice(0, half).toWellFormed()}\n[... omitted ...]\n${text.slice(-half).toWellFormed()}`
		: "[... omitted ...]";
}

// Unknown tools may change external state. Only defer known lookups.
const LOOKUP_TOOLS: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	find: true,
	ast_grep: true,
	web_search: true,
};

function compactResult(call: ToolCall, result: ToolResultMessage): ToolResultMessage {
	const first = result.content[0];
	// An accepted projection can itself need shrinking. Don't erase its original target.
	if (first?.type === "text" && first.text.startsWith("[collapsed 1 tool call (") && result.content.length === 1)
		return result;
	const note = collapsedExchangeNote(call);
	const status = result.isError ? "error" : "completed";
	let detail = "";
	if (first?.type === "text") {
		if (first.text.length <= 160) detail = `\n${first.text}`;
		// A read can contain a short finding followed by a long repeated-read notice.
		else if (call.name === "task" || call.name === "read") detail = `\n${clipUserText(first.text, 160)}`;
	}
	return {
		...result,
		providerMetadata: undefined,
		content: [{ type: "text", text: `${note} ${status}${detail}` }],
	};
}

function project(
	messages: Message[],
	tokenizer: Tokenizer,
	budget: number,
	windowBudget: number,
	notice: Message,
	preserveLast: boolean,
): Message[] {
	const kept = new Map<number, Message>();
	const cost = (message: Message) => tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
	const noticeCost = cost(notice);
	let remaining = budget - noticeCost;
	const users: number[] = [];
	for (const [i, message] of messages.entries()) {
		if (message === notice) continue;
		if (message.role === "developer" || (preserveLast && i === messages.length - 1)) {
			kept.set(i, message);
			remaining -= cost(message);
		} else if (message.role === "user") users.push(i);
	}
	if (remaining < MESSAGE_FRAMING_TOKENS) throw new Error(NO_CONTEXT_ROOM);

	const first = users[0];
	const latest = users.at(-1);
	const goalCost = first === undefined ? 0 : cost(messages[first]!);
	const endpoints = goalCost + (latest === undefined || latest === first ? 0 : cost(messages[latest]!));
	const noticeHeadroom = Math.min(noticeCost, windowBudget - budget);

	// A later report and "continue" need not be the decision. Prefer the most
	// recent explicit question and its answer, leaving ordinary replies for later.
	let decision: { index: number; cost: number } | undefined;
	for (let n = users.length - 1; n > 0; n--) {
		const index = users[n]!;
		const question = messages[index - 1];
		if (
			question?.role !== "assistant" ||
			question.content.some(part => part.type === "toolCall") ||
			!question.content.some(part => part.type === "text" && /？|\?(?:\s|$)/u.test(part.text))
		)
			continue;
		const pairCost = cost(question) + (index === latest ? 0 : cost(messages[index]!));
		if (endpoints + pairCost > remaining + noticeHeadroom) continue;
		decision = { index, cost: pairCost };
		break;
	}

	// A long instruction must not crowd out evidence that it already ran. Short
	// instructions leave the rest available for complete action pairs.
	const userReserve = Math.min(endpoints + (decision?.cost ?? 0), Math.floor(remaining / 2));
	const exchanges = new Map<number, number>();
	const lookups: number[] = [];
	function keepExchange(i: number, reserve: number): void {
		const message = messages[i]!;
		if (message.role !== "assistant") return;
		const calls = message.content.filter(part => part.type === "toolCall");
		const pending = new Map(calls.map(call => [call.id, call]));
		const compact: Message[] = [{ ...message, content: calls.map(collapsedToolCall), providerPayload: undefined }];
		let originalCost = cost(message);
		for (let j = i + 1; j < messages.length; j++) {
			const result = messages[j]!;
			if (result.role !== "toolResult") break;
			const call = pending.get(result.toolCallId);
			if (!call || call.name !== result.toolName || kept.has(j)) break;
			pending.delete(call.id);
			compact.push(compactResult(call, result));
			originalCost += cost(result);
		}
		if (pending.size || compact.length !== calls.length + 1 || messages[i + compact.length]?.role === "toolResult")
			return;
		const compactCost = compact.reduce((sum, item) => sum + cost(item), 0);
		const minimum = Math.min(originalCost, compactCost);
		if (minimum > remaining - reserve) return;
		for (let j = 0; j < compact.length; j++)
			kept.set(i + j, originalCost <= compactCost ? messages[i + j]! : compact[j]!);
		remaining -= minimum;
		exchanges.set(i, originalCost - minimum);
	}

	for (let i = messages.length - 2; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant" || messages[i + 1]!.role !== "toolResult") continue;
		if (message.content.every(part => part.type !== "toolCall" || LOOKUP_TOOLS[part.name] === true)) lookups.push(i);
		else keepExchange(i, userReserve);
	}

	// Only the recovery notice may spill beyond the soft history target.
	if (decision && endpoints + decision.cost <= remaining + noticeHeadroom) {
		const { index } = decision;
		kept.set(index - 1, messages[index - 1]!);
		if (index !== latest) kept.set(index, messages[index]!);
		remaining = Math.max(endpoints, remaining - decision.cost);
	}
	const endpointsFit = endpoints <= remaining;
	// Give both ends a share even when the most recent submission alone is enormous.
	for (let n = users.length - 1; n >= 0; n--) {
		const index = users[n]!;
		if (kept.has(index)) continue;
		const message = messages[index]!;
		if (message.role !== "user") continue;
		const reserved = n === 0 ? 0 : endpointsFit ? goalCost : Math.min(goalCost, Math.floor(remaining / 2));
		const room = remaining - reserved;
		let fitted = message;
		if (cost(message) > room) {
			if (n !== 0 && n !== users.length - 1) continue;
			const text = textContent(message.content, "\n");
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

	// Keep the latest question/decision pairs ahead of older replies and tool logs.
	for (let n = users.length - 1; n >= 0; n--) {
		const index = users[n]!;
		const question = messages[index - 1];
		if (
			!kept.has(index) ||
			kept.has(index - 1) ||
			question?.role !== "assistant" ||
			question.content.some(part => part.type === "toolCall")
		)
			continue;
		if (cost(question) <= remaining) {
			kept.set(index - 1, question);
			remaining -= cost(question);
		}
	}
	for (const index of lookups) keepExchange(index, 0);
	for (const [index, extra] of exchanges) {
		if (!extra || extra > remaining) continue;
		kept.set(index, messages[index]!);
		for (let j = index + 1; messages[j]?.role === "toolResult"; j++) kept.set(j, messages[j]!);
		remaining -= extra;
	}
	for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
		const message = messages[i]!;
		if (kept.has(i) || message.role !== "assistant" || message.content.some(part => part.type === "toolCall"))
			continue;
		const total = cost(message);
		if (total > remaining) continue;
		kept.set(i, message);
		remaining -= total;
	}
	if (!kept.size) throw new Error(NO_CONTEXT_ROOM);
	return [...kept.keys()]
		.sort((a, b) => a - b)
		.map(index => kept.get(index)!)
		.concat(notice);
}
