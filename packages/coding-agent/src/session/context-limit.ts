import {
	countFramingTokens,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	type Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { collapsedExchangeNote, collapsedToolCall } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Message, Model, SimpleStreamOptions, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { RequestBudget, UploadMeasurement } from "@oh-my-pi/pi-ai/utils/request-budget";
import reminder from "../fork/prompts/system/context-limit.md" with { type: "text" };
import { limitContextWindow } from "./context-settings";
import { assistantTurnProducedOutput, mentionedTextFiles, type MentionedTextFile, textFileMessage } from "./messages";
import { textContent } from "./transcript/transcript-entry";

export const NO_CONTEXT_ROOM = "--max-context: not enough room for instructions, tools and a reply";
export const kStreamResumeReminder = Symbol("stream-resume-reminder");
export const kBoundedAnswerReminder = Symbol("bounded-answer-reminder");
const MIN_RECOVERY_HISTORY = 512;

interface ReducedHistory {
	source: Message[];
	sent: Message[];
	maxTokens?: number;
	notice?: Message;
	files?: { messages: Message[]; budget: number; maxTokens?: number };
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
	#failures = 0;
	#lastUpload?: UploadMeasurement;
	#incremental = false;
	rejectedEncodings?: Set<string>;
	summaryAttempted = false;
	handoffAttempted = false;
	/** The original output cap, before fitting the history a handoff may replace. */
	handoff?: { due: boolean; maxTokens?: number };
	compactionFailed = false;
	#accepted?: ReducedHistory;
	#pending?: ReducedHistory;

	constructor(readonly ceiling: number | true) {}

	get failures(): number {
		return this.#failures;
	}

	/** Only failed sends advance recovery. Local fitting passes reuse the same attempt. */
	recordFailure(): number {
		return ++this.#failures;
	}

	/** Replay once, then try a digest before progressively trimming the saved copy. */
	get #reductionLevel(): number {
		return Math.max(0, this.#failures - 1);
	}

	/** Consulted before counting the failure of the request that just ran. */
	get canFallbackOnFailure(): boolean {
		return this.#reductionLevel > 0;
	}

	get canCheckHandoff(): boolean {
		// An encoding downgrade changes upload size even on an otherwise unchanged retry.
		return !this.#failures || !!this.rejectedEncodings?.size;
	}

	retryReduction(codex: boolean) {
		const level = this.#reductionLevel;
		const incremental = !codex && this.#incremental;
		// Full replays after the first reduction are trimmed in fit(). Appends can only trim their suffix.
		if (!level || (level > 1 && !incremental)) return;
		return { incremental, upload: codex ? this.#lastUpload : undefined };
	}

	noteUpload(budget: RequestBudget, codex: boolean): void {
		this.#incremental = !codex && budget.incremental === true;
		if (!codex) return;
		this.rejectedEncodings = budget.rejectedEncodings;
		if (!budget.rejected || budget.rejected.remote) this.#lastUpload = budget.upload;
	}

	get hasAcceptedReduction(): boolean {
		return !!this.#accepted;
	}

	acceptedReductionTokens(tokenizer: Tokenizer): number {
		if (!this.#accepted) return 0;
		const { source, sent } = this.#accepted;
		return Math.max(0, tokenizer.countMessages(source) - tokenizer.countMessages(sent));
	}

	get pendingFiles() {
		return this.#pending?.files;
	}

	clearHistory(): void {
		this.#lastUpload = undefined;
		this.#incremental = this.summaryAttempted = false;
		this.#accepted = this.#pending = undefined;
		this.handoff = undefined;
		this.handoffAttempted = false;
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
	stageRequest(source: Message[], sent: Message[], maxTokens?: number): void {
		const normalized = withoutExpiredBoundedAnswerReminder(source);
		this.#pending = {
			source: normalized === source ? source.slice() : normalized,
			sent,
			maxTokens,
			notice: sent.find(m => kRecoveryNotice in m),
		};
	}

	accept(): void {
		if (this.#pending) {
			const { source, sent } = this.#pending;
			const unchanged =
				source.length === sent.length && source.every((m, i) => m === sent[i] || Bun.deepEquals(m, sent[i]));
			this.#accepted = unchanged ? undefined : this.#pending;
		}
		this.reset();
	}

	reset(): void {
		this.#pending = undefined;
		this.handoff = undefined;
		this.handoffAttempted = false;
		this.#failures = 0;
		this.rejectedEncodings = undefined;
		this.#lastUpload = undefined;
		this.#incremental = this.summaryAttempted = false;
		this.compactionFailed = false;
	}

	fit(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
		tokenizer: Tokenizer,
		mode: "main" | "side" | "handoff",
		handoffPercent?: number,
		fileProjection?: Message[],
	): Context {
		const main = mode === "main";
		const reductionLevel = main ? this.#reductionLevel : 0;
		const window = limitContextWindow(model.contextWindow, this.ceiling);
		// Local counts don't include every provider's chat template or tokenizer differences.
		const headway = Math.max(OUTPUT_FIT_HEADWAY_TOKENS, Math.ceil(window * 0.05));
		const framing = countFramingTokens(context, tokenizer);
		const room = window - framing - headway;
		const requested = Math.min(options.maxTokens ?? Infinity, model.maxTokens || window);
		const reserve = Math.min(requested, MIN_FITTED_OUTPUT_TOKENS);
		const source = withoutExpiredBoundedAnswerReminder(context.messages);
		let messages = source;
		let retryMaxTokens: number | undefined;
		if (fileProjection) {
			messages = fileProjection;
		} else if (mode !== "side") {
			// An unchanged retry needs the exact projection that failed, even before
			// an assistant response has committed it for subsequent turns.
			if (main && !this.#failures) this.#pending = undefined;
			const prior = main ? (this.#pending ?? this.#accepted) : this.#accepted;
			if (prior) {
				// Only append to an unchanged source. Never replay stale content after a rewrite.
				if (
					(main ? source.length >= prior.source.length : source.length > prior.source.length) &&
					prior.source.every(
						(m, i) =>
							m === source[i] ||
							(!!mentionedTextFiles(m) === !!mentionedTextFiles(source[i]!) && Bun.deepEquals(m, source[i])),
					)
				) {
					// Once a locally reduced request has also failed, the gateway may
					// accept less than the token floor. Never trim a newly appended action.
					if (reductionLevel > 1 && prior === this.#pending && prior.notice)
						prior.sent = reduceSerialHistory(prior.sent);
					messages = prior.sent;
					if (this.#failures === 1 && prior === this.#pending && source.length === prior.source.length)
						retryMaxTokens = prior.maxTokens;
					if (source.length > prior.source.length) {
						messages = messages.slice();
						for (let i = prior.source.length; i < source.length; i++) messages.push(source[i]!);
					}
				} else if (main) {
					this.clearHistory();
				}
			}
		}
		// An accepted main-turn projection may include a directive to resume work.
		if (mode === "handoff" && messages.some(message => kRecoveryNotice in message)) {
			messages = messages.filter(message => !(kRecoveryNotice in message));
		}
		const latestReminder = messages.findLastIndex(message => kStreamResumeReminder in message);
		if (latestReminder > 0 && messages.some((message, i) => i < latestReminder && kStreamResumeReminder in message)) {
			messages = messages.filter((message, i) => i === latestReminder || !(kStreamResumeReminder in message));
		}
		const size = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
		if (main) {
			this.handoff =
				handoffPercent !== undefined && !this.summaryAttempted
					? { due: size + framing >= (window * handoffPercent) / 100, maxTokens: options.maxTokens }
					: undefined;
		}
		const level = main && this.compactionFailed ? Math.max(reductionLevel, 1) : reductionLevel;
		const divisor = 2 ** Math.min(level, 16);
		let budget = room - reserve;
		if (level && (!this.#failures || (reductionLevel > 1 && !this.#incremental))) {
			const fixed = fixedCost(messages, tokenizer, false, true);
			const history = Math.min(size, budget) - fixed;
			budget = Math.min(budget, fixed + Math.max(MIN_RECOVERY_HISTORY, Math.floor(history / divisor)));
		}
		let input = size;
		if (size > budget) {
			// A summarizer with its own source slicing must re-plan rather than lose material here.
			if (mode === "side" || budget <= 0) throw new Error(NO_CONTEXT_ROOM);
			const notice = main ? ((this.#pending ?? this.#accepted)?.notice ?? recoveryNotice()) : undefined;
			// If old replies and tool output alone can pay the deficit, keep all
			// the user's evidence. Don't clip a current attachment just to save a log.
			if (messages.some(m => m.role === "assistant") && messages.some(mentionedTextFiles)) {
				const replay = project(messages, tokenizer, budget, room - reserve, notice);
				if (replay && messages.every(m => m.role !== "user" || replay.includes(m))) {
					messages = replay;
					input = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
				}
			}
			// Fit a safe synchronous copy for token-only callers. The main Codex
			// sender can substitute digests after giving handoff first refusal.
			const before = messages;
			while (input > budget) {
				const file = largestAttachment(messages);
				if (!file) {
					// File paths, wrappers and short bodies are now fixed. Only relax the retry target,
					// never the actual window or the space reserved for the answer.
					if (
						model.api === "openai-codex-responses" &&
						budget < room - reserve &&
						messages.some(mentionedTextFiles)
					) {
						const floor = fixedCost(messages, tokenizer, false) + MIN_RECOVERY_HISTORY;
						budget = Math.min(room - reserve, Math.max(budget, floor));
					}
					break;
				}
				messages = file.clip((input - budget) / Math.max(1, tokenizer.countMessage(file.input)));
				input = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
			}
			const files =
				main && model.api === "openai-codex-responses" && !fileProjection && before !== messages
					? { messages: before, budget, maxTokens: options.maxTokens }
					: undefined;
			if (input > budget) {
				const fitted = project(messages, tokenizer, budget, room - reserve, notice);
				if (!fitted) throw new Error(NO_CONTEXT_ROOM);
				messages = fitted;
				input = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
			}
			if (main) {
				this.stageRequest(source, messages);
				if (files) this.#pending!.files = files;
			}
		}
		if (input + reserve > room) throw new Error(NO_CONTEXT_ROOM);
		const output = Math.min(room - input, requested);
		options.maxTokens = Math.min(retryMaxTokens ?? Infinity, Math.max(reserve, Math.floor(output / divisor)));
		return messages === context.messages ? context : { ...context, messages };
	}
}

export function clipUserText(text: string, length: number): string {
	const half = Math.floor(length / 2);
	return half
		? `${text.slice(0, half).toWellFormed()}\n[... omitted ...]\n${text.slice(-half).toWellFormed()}`
		: "[... omitted ...]";
}

/** Work on one file at a time so every fit/HTTP preflight can spare the remaining files. */
export function largestAttachment(messages: Message[]) {
	let largest:
		| { index: number; files: MentionedTextFile[]; offset: number; file: MentionedTextFile; size: number }
		| undefined;
	for (const [index, message] of messages.entries()) {
		const files = mentionedTextFiles(message);
		if (!files) continue;
		for (const [offset, file] of files.entries()) {
			const size = Buffer.byteLength(file.content);
			if (size > (largest?.size ?? 32)) largest = { index, files, offset, file, size };
		}
	}
	if (!largest) return;
	const { index, files, offset, file, size } = largest;
	const timestamp = messages[index]!.timestamp;
	function replace(content: string) {
		const changed = files.with(offset, { path: file.path, content, reduced: true });
		return messages.with(index, textFileMessage(timestamp, changed));
	}
	return {
		index,
		size,
		reduced: file.reduced,
		input: textFileMessage(timestamp, [file]),
		replace,
		clip(fraction: number) {
			const length = Math.floor(file.content.length * Math.min(0.75, Math.max(0, 1 - fraction)));
			return replace(clipUserText(file.content, length > 64 ? length : 0));
		},
	};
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

const kRecoveryNotice = Symbol("recovery-notice");
const kActionReceipt = Symbol("action-receipt");

function isQuestion(message: Message, answer: Message | undefined): boolean {
	if (message.role !== "assistant") return false;
	if (message.content.some(p => p.type === "text" && /？|\?(?:\s|$)/u.test(p.text))) return true;
	// A short reply such as “选 A” can refer to a labeled option in a long, declarative message.
	if (answer?.role !== "user") return false;
	const label = textContent(answer.content).match(/\b([A-Z]|\d+)\b[。.!！\s]*$/u)?.[1];
	if (!label) return false;
	const option = new RegExp(`\\b${label}\\b`);
	return message.content.some(p => p.type === "text" && option.test(p.text));
}

export function expendableReply(message: Message, answer: Message | undefined): boolean {
	return (
		message.role === "assistant" &&
		!(kActionReceipt in message) &&
		!isQuestion(message, answer) &&
		!message.content.some(part => part.type === "toolCall")
	);
}

function recoveryNotice(): Message & { [kRecoveryNotice]: true } {
	return {
		role: "developer",
		content: reminder.trim(),
		attribution: "agent",
		timestamp: Date.now(),
		[kRecoveryNotice]: true,
	};
}

/** Match parallel results by ID and name, never consuming a partial or orphaned batch. */
export function completeExchange(messages: Message[], index: number) {
	const assistant = messages[index];
	if (assistant?.role !== "assistant") return;
	const calls = assistant.content.filter(block => block.type === "toolCall");
	if (!calls.length) return;
	const pending = new Map(calls.map(call => [call.id, call]));
	const ordered: ToolCall[] = [];
	for (let j = index + 1; j < messages.length; j++) {
		const result = messages[j]!;
		if (result.role !== "toolResult") break;
		const call = pending.get(result.toolCallId);
		if (!call || call.name !== result.toolName) return;
		pending.delete(call.id);
		ordered.push(call);
	}
	if (!pending.size && ordered.length === calls.length) return { calls, ordered };
}

/** Halve completed serial actions on each refusal, keeping the newest and all parallel batches. */
function reduceSerialHistory(messages: Message[]): Message[] {
	const singles: number[] = [];
	for (const [index, message] of messages.entries()) {
		if (message.role !== "assistant") continue;
		if (kActionReceipt in message) {
			if (message[kActionReceipt] === "single") singles.push(index);
		} else if (messages[index + 1]?.role === "toolResult") {
			const exchange = completeExchange(messages, index);
			if (exchange?.calls.length === 1 && LOOKUP_TOOLS[exchange.calls[0]!.name] !== true) singles.push(index);
		}
	}
	const drop = Math.floor(singles.length / 2);
	if (!drop) return messages;
	let next = 0;
	return messages.filter((message, index) => {
		if (next < drop && index === singles[next]) {
			next++;
			return false;
		}
		return message.role !== "toolResult" || !next || index !== singles[next - 1]! + 1;
	});
}

function fixedCost(messages: Message[], tokenizer: Tokenizer, preserveLast: boolean, canClipFiles = false): number {
	let fixed = 0;
	for (const [i, message] of messages.entries()) {
		if (
			(message.role === "developer" && !(canClipFiles && mentionedTextFiles(message))) ||
			(kActionReceipt in message && message[kActionReceipt] === "parallel") ||
			(preserveLast && i === messages.length - 1)
		)
			fixed += tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
	}
	return fixed;
}

/** Only a measured byte refusal can force the request below the recovery floor. */
export function projectReplay(
	messages: Message[],
	tokenizer: Tokenizer,
	fraction: number | undefined,
	preserveLast: boolean,
): Message[] | undefined {
	const notice = preserveLast ? undefined : (messages.find(m => kRecoveryNotice in m) ?? recoveryNotice());
	const size = tokenizer.countMessages(messages) + messages.length * MESSAGE_FRAMING_TOKENS;
	const fixed = fixedCost(messages, tokenizer, preserveLast);
	const afterServiceFailure = fraction === undefined;
	const budget = afterServiceFailure
		? fixed + Math.max(MIN_RECOVERY_HISTORY, Math.floor((size - fixed) / 2))
		: size - Math.ceil((size - fixed) * Math.max(0.1, Math.min(fraction, 0.5)));
	if (budget >= size) return;
	// A measured refusal must make progress even if only receipts remain.
	return project(messages, tokenizer, budget, afterServiceFailure ? size : size - 1, notice, afterServiceFailure);
}

function project(
	messages: Message[],
	tokenizer: Tokenizer,
	budget: number,
	windowBudget: number,
	notice: Message | undefined,
	afterServiceFailure = false,
): Message[] | undefined {
	// Main requests end in a recovery notice; handoffs already have a fixed final instruction.
	const preserveLast = !notice;
	const kept = new Map<number, Message>();
	const cost = (message: Message) => tokenizer.countMessage(message) + MESSAGE_FRAMING_TOKENS;
	const noticeCost = notice ? cost(notice) : 0;
	let remaining = budget - noticeCost;
	const users: number[] = [];
	for (const [i, message] of messages.entries()) {
		if (message === notice) continue;
		if (
			message.role === "developer" ||
			(kActionReceipt in message && message[kActionReceipt] === "parallel") ||
			(preserveLast && i === messages.length - 1)
		) {
			kept.set(i, message);
			remaining -= cost(message);
		} else if (message.role === "user") users.push(i);
	}
	if (remaining < MESSAGE_FRAMING_TOKENS) return;

	const first = users[0];
	const latest = users.at(-1);
	const goalCost = first === undefined ? 0 : cost(messages[first]!);
	const endpoints = goalCost + (latest === undefined || latest === first ? 0 : cost(messages[latest]!));
	let headroom = windowBudget - budget;

	// A later report and "continue" need not be the decision. Prefer the most
	// recent explicit question and its answer, leaving ordinary replies for later.
	let decision: { index: number; cost: number } | undefined;
	for (let n = users.length - 1; n > 0; n--) {
		const index = users[n]!;
		const question = messages[index - 1];
		if (
			question?.role !== "assistant" ||
			!isQuestion(question, messages[index]) ||
			question.content.some(p => p.type === "toolCall")
		)
			continue;
		const pairCost = cost(question) + (index === latest ? 0 : cost(messages[index]!));
		if (endpoints + pairCost > remaining + Math.min(noticeCost, headroom)) continue;
		decision = { index, cost: pairCost };
		break;
	}

	// A long instruction must not crowd out evidence that it already ran. Short
	// instructions leave the rest available for complete action pairs.
	const userReserve = Math.min(endpoints + (decision?.cost ?? 0), Math.floor(remaining / 2));
	const exchanges = new Map<number, number>();
	const lookups: number[] = [];
	const singles: number[] = [];
	function keepReceipt(i: number, record: Message, reserve: number): void {
		const receiptCost = cost(record);
		const spill = Math.max(0, receiptCost + reserve - remaining);
		if (spill > headroom && kActionReceipt in record && record[kActionReceipt] === "single") return;
		headroom -= spill;
		kept.set(i, record);
		remaining += spill - receiptCost;
	}
	function keepExchange(i: number, reserve: number): void {
		const message = messages[i]!;
		if (message.role !== "assistant") return;
		const exchange = completeExchange(messages, i);
		if (!exchange) return;
		const { calls, ordered } = exchange;
		const compact: Message[] = [{ ...message, content: calls.map(collapsedToolCall), providerPayload: undefined }];
		let originalCost = cost(message);
		for (const [offset, call] of ordered.entries()) {
			const j = i + 1 + offset;
			const result = messages[j]!;
			if (result.role !== "toolResult" || kept.has(j)) return;
			compact.push(compactResult(call, result));
			originalCost += cost(result);
		}
		const compactCost = compact.reduce((sum, item) => sum + cost(item), 0);
		const minimum = Math.min(originalCost, compactCost);
		if (minimum > remaining - reserve) {
			// When a complete exchange won't fit, retain action receipts but let lookups go.
			if (calls.every(call => LOOKUP_TOOLS[call.name] === true)) return;
			const receipts: string[] = [];
			for (const [offset, call] of ordered.entries()) {
				const result = compact[offset + 1]!;
				if (result.role !== "toolResult") return;
				receipts.push(`${call.id}: ${textContent(result.content, " ")}`);
			}
			const record = {
				...message,
				content: [{ type: "text" as const, text: receipts.join("\n") }],
				providerPayload: undefined,
				stopReason: "stop" as const,
				[kActionReceipt]: calls.length === 1 ? "single" : "parallel",
			};
			keepReceipt(i, record, reserve);
			return;
		}
		for (let j = 0; j < compact.length; j++)
			kept.set(i + j, originalCost <= compactCost ? messages[i + j]! : compact[j]!);
		remaining -= minimum;
		exchanges.set(i, originalCost - minimum);
	}

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant" || kept.has(i)) continue;
		if (kActionReceipt in message) {
			singles.push(i);
			continue;
		}
		if (messages[i + 1]?.role !== "toolResult") continue;
		let calls = 0;
		let action = false;
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			calls++;
			if (LOOKUP_TOOLS[part.name] !== true) action = true;
		}
		if (!action) lookups.push(i);
		else if (calls === 1) singles.push(i);
		else keepExchange(i, userReserve);
	}

	if (headroom < 0) return;
	if (decision && endpoints + decision.cost <= remaining + Math.min(noticeCost, headroom)) {
		const { index } = decision;
		kept.set(index - 1, messages[index - 1]!);
		if (index !== latest) kept.set(index, messages[index]!);
		remaining -= decision.cost;
	}
	// Cover the notice before singles claim the spare window. For a complete
	// instruction alongside actions, share spare space with receipts, bounded
	// by one recovery floor so long histories still shrink on repeated failures.
	const shortfall = Math.max(0, endpoints - remaining);
	const allowance = singles.length && notice ? Math.min(MIN_RECOVERY_HISTORY, Math.floor(headroom / 2)) : 0;
	const endpointsFit = shortfall <= Math.min(Math.max(noticeCost, allowance), headroom);
	if (endpointsFit) {
		headroom -= shortfall;
		remaining += shortfall;
	}
	const reserve = endpointsFit ? endpoints : userReserve;
	// Reconsider earlier receipts alongside new actions, newest first. Only
	// parallel batches are indivisible; old singles must not block recovery.
	for (const index of singles) {
		const message = messages[index]!;
		if (kActionReceipt in message) keepReceipt(index, message, reserve);
		else keepExchange(index, reserve);
		// On a failed send, borrowing the whole window for old receipts can
		// make the retry larger than the rejected body. Protect only the newest.
		if (afterServiceFailure && kept.has(index)) headroom = 0;
	}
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
			if (cost(fitted) > room) return;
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
	if (!kept.size) return;
	const projected = [...kept.keys()].sort((a, b) => a - b).map(index => kept.get(index)!);
	if (notice) projected.push(notice);
	return projected;
}
