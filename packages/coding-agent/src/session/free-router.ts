import { countContextOverrun, type StreamFn, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { contextHasImages } from "../blob-broker/context-images";
import { getFreeCandidates, getLocalFreeCandidates, suppressFreeCandidate } from "../config/free-candidates";
import { JCH_FREE_AUTH_ERROR } from "../config/jch-free";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { CostCapError } from "./cost-gate";
import { getFreeCooldowns, rankFreeModels, recordFreeSuccess, setFreeCooldown } from "./free-ranking";

const tokenizers = new WeakMap<Model, Tokenizer>();

function overCapacity(model: Model, context: Context): boolean {
	let tokenizer = tokenizers.get(model);
	if (!tokenizer) {
		tokenizer = new Tokenizer(model);
		tokenizers.set(model, tokenizer);
	}
	return countContextOverrun(context, model, tokenizer) !== undefined;
}

/** Same first-token criterion as `omp bench` so live timing and measurements agree. */
function isFirstTokenEvent(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta":
			return event.delta.length > 0;
		case "text_end":
		case "thinking_end":
			return event.content.length > 0;
		case "image_end":
			return true;
		default:
			return false;
	}
}

interface Failure {
	reason: string;
	cooldown?: number;
	overflow?: boolean;
	timeout?: boolean;
	withdrawn?: boolean;
}

export function freeFailure(model: Model, error: AssistantMessage): Failure {
	const status = error.errorStatus ?? AIError.status({ message: error.errorMessage });
	const text = error.errorMessage ?? "";
	const window = model.contextWindow ?? undefined;
	if (
		AIError.isContextOverflow(error, window) &&
		(!AIError.isPayloadRejection(error) || AIError.isUsageBackedContextOverflow(error, window))
	) {
		return { reason: "上下文过长", overflow: true };
	}
	const quota = AIError.isUsageLimitOutcome(status, text);
	if (quota || status === 429 || AIError.parseRateLimitReason(text) === "RATE_LIMIT_EXCEEDED") {
		return {
			reason: quota ? "额度耗尽" : "限流",
			cooldown: extractProviderRetryHint(model.provider, text, model.baseUrl) ?? (quota ? 3600000 : 300000),
		};
	}
	if (status === 404) return { reason: "模型不可用", withdrawn: true };
	if (status === 401 || status === 403) return { reason: "OpenCode Go 认证或访问被拒绝" };
	if (status && status >= 400 && status < 500 && status !== 408) return { reason: `请求被拒绝 (${status})` };
	return { reason: status ? `服务异常 (${status})` : "连接或服务异常", cooldown: 60000 };
}

/** Candidates are already speed-ranked. A cooldown changes priority, never eligibility. */
export function freeOrder(models: Model[], context: Context, cooldowns: Map<string, number>, now: number): Model[] {
	const images = contextHasImages(context);
	const tools = Boolean(context.tools?.length);
	return models
		.filter(m => (!images || m.input.includes("image")) && (!tools || m.supportsTools !== false))
		.sort((a, b) => Number((cooldowns.get(a.id) ?? 0) > now) - Number((cooldowns.get(b.id) ?? 0) > now));
}

/** Keep the selector virtual. Display the serving window, but try wider free models before summarizing. */
export interface FreeContext {
	active: Model;
	maintenance: Model;
}

export function freeContext(virtual: Model, selected: Model, candidates: Model[], ceiling?: number): FreeContext {
	const window = (model: Model) =>
		ceiling === undefined ? model.contextWindow : Math.min(ceiling, model.contextWindow || ceiling);
	const contextWindow = window(selected);
	const active = virtual.contextWindow === contextWindow ? virtual : { ...virtual, contextWindow };
	let largest = contextWindow;
	for (const model of candidates) {
		const size = window(model);
		if (size && size > (largest ?? 0)) largest = size;
	}
	return { active, maintenance: largest === contextWindow ? active : { ...active, contextWindow: largest } };
}

/** Startup, resume and /model must not issue a discovery request. */
export async function initialFreeContext(
	virtual: Model,
	registry: ModelRegistry,
	settings: Settings,
	previous: string | undefined,
	tools: boolean,
) {
	const candidates = (await getLocalFreeCandidates(registry)).filter(model => !tools || model.supportsTools !== false);
	const selected =
		candidates.find(model => model.id === previous) ??
		rankFreeModels(candidates, settings.getStorage()).find(model => model.contextWindow);
	return selected && freeContext(virtual, selected, candidates, settings.maxContext);
}

interface RouteOptions {
	registry: ModelRegistry;
	settings: Settings;
	sessionId: string;
	dispatch: StreamFn;
	notify: (message: string) => void;
	previousModel?: string;
	onSelect?: (model: Model, candidates: Model[]) => void;
}

export function streamFreeModel(
	virtual: Model,
	context: Context,
	options: SimpleStreamOptions,
	route: RouteOptions,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	const { registry, settings, notify } = route;
	const storage = settings.getStorage() ?? undefined;
	const { signal } = options;
	const failures = new Map<string, Failure>();
	const attempted = new Set<string>();
	let previous = route.previousModel;

	// One transport invocation owns the entire upstream credential rotation. A replacement
	// stream's start event resets the agent loop's partial message, not the completed history.
	async function attempt(model: Model, timeoutMs: number, start: number): Promise<Failure | undefined> {
		const stop = new AbortController();
		const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
		const timer = setTimeout(() => stop.abort(), timeoutMs);
		let first: number | undefined;
		async function pump(): Promise<Failure | undefined> {
			const inner = await route.dispatch(model, context, {
				...options,
				apiKey: registry.resolver(model, route.sessionId),
				serviceTier: undefined,
				fallbacks: [],
				fallbackCreditRedemption: undefined,
				reasoning: clampThinkingLevelForModel(model, options.reasoning),
				maxTokens:
					options.maxTokens && model.maxTokens ? Math.min(options.maxTokens, model.maxTokens) : options.maxTokens,
				signal: active,
			});
			for await (const event of inner) {
				active.throwIfAborted();
				if (event.type === "error") {
					// A size refusal belongs to the caller, not the candidate's health record.
					if (!options.requestBudget?.rejected) return freeFailure(model, event.error);
					outer.push(event);
					return;
				}
				if (first === undefined && isFirstTokenEvent(event)) {
					first = performance.now();
					clearTimeout(timer);
				}
				outer.push(event);
				if (event.type === "done") {
					const end = performance.now();
					try {
						recordFreeSuccess(
							model,
							first === undefined ? undefined : first - start,
							first === undefined ? end - start : end - first,
							event.message.usage.output,
							storage,
						);
					} catch (error) {
						logger.warn("Could not save free model performance", { error: String(error) });
					}
					return;
				}
			}
			return { reason: "响应中断", cooldown: 60000 };
		}
		try {
			return await untilAborted(active, pump);
		} catch (error) {
			signal?.throwIfAborted();
			if (stop.signal.aborted) return { reason: "首 token 超时", timeout: true, cooldown: 60000 };
			if (error instanceof CostCapError || options.requestBudget?.rejected) throw error;
			return freeFailure(model, createProviderErrorMessage(model, error));
		} finally {
			clearTimeout(timer);
		}
	}

	async function run(): Promise<void> {
		signal?.throwIfAborted();
		if (!registry.hasConfiguredAuth(virtual)) throw new Error(JCH_FREE_AUTH_ERROR);
		let slow: Model | undefined;
		let discoveryFailed = false;
		let candidates: Model[] = [];
		let switchReason: string | undefined;
		async function tryModel(model: Model, timeout: number): Promise<boolean> {
			signal?.throwIfAborted();
			const reason = previous ? (failures.get(previous)?.reason ?? switchReason) : undefined;
			if (previous && previous !== model.id) notify(`${previous}：${reason}，切换至 ${model.id}`);
			route.onSelect?.(model, candidates);
			attempted.add(model.id);
			const started = performance.now();
			const failure = await attempt(model, timeout, started);
			logger.debug("jch/free model attempt", {
				sessionId: route.sessionId,
				model: model.id,
				previousModel: previous,
				switchReason: previous !== model.id ? reason : undefined,
				durationMs: Math.round(performance.now() - started),
				outcome: failure?.reason ?? "success",
			});
			if (!failure) return true;
			previous = model.id;
			failures.set(model.id, failure);
			if (failure.withdrawn) suppressFreeCandidate(model.id);
			if (failure.cooldown) setFreeCooldown(model.id, Date.now() + failure.cooldown, storage);
			return false;
		}
		let batch = await getFreeCandidates(registry, "initial", signal);
		for (;;) {
			signal?.throwIfAborted();
			discoveryFailed = batch.discoveryFailed;
			if (discoveryFailed && !batch.models.length) break;
			const ranked = rankFreeModels(batch.models, storage);
			const cooldowns = getFreeCooldowns(storage);
			const now = Date.now();
			candidates = freeOrder(ranked, context, cooldowns, now);
			if (previous && !attempted.size) {
				const prior = ranked.find(model => model.id === previous);
				switchReason = !prior
					? "已不在免费候选中"
					: !candidates.includes(prior)
						? "不支持本次图片或工具"
						: (cooldowns.get(previous) ?? 0) > now
							? "暂时冷却中"
							: "按预计耗时重新排序";
			}
			slow = candidates.find(m => failures.get(m.id)?.timeout);
			for (const model of candidates) {
				if (attempted.has(model.id)) continue;
				if (overCapacity(model, context)) {
					failures.set(model.id, { reason: "上下文过长", overflow: true });
					continue;
				}
				failures.delete(model.id);
				if (await tryModel(model, 30000)) return;
				if (!slow && failures.get(model.id)?.timeout) slow = model;
			}
			if (batch.refreshed) break;
			try {
				batch = await getFreeCandidates(registry, "retry", signal);
			} catch {
				signal?.throwIfAborted();
				discoveryFailed = true;
				break;
			}
		}
		// A successful refresh supersedes withdrawn and incompatible candidates for recovery,
		// but their failures still belong in the final diagnostic.
		const overflow = candidates.length > 0 && candidates.every(model => failures.get(model.id)?.overflow);
		const attemptedFailures = Array.from(failures).flatMap(([id, failure]) => (attempted.has(id) ? [failure] : []));
		if (
			slow &&
			attemptedFailures.length > 0 &&
			attemptedFailures.every(f => f.timeout) &&
			(await tryModel(slow, 60000))
		) {
			return;
		}
		signal?.throwIfAborted();
		const details = Array.from(failures, ([id, f]) => `${id}: ${f.reason}`);
		if (discoveryFailed) details.push("无法刷新 Go 目录");
		const error: AssistantMessage = createProviderErrorMessage(
			virtual,
			`jch/free: 没有可用的 OpenCode Go 免费模型。${details.join("；")}`,
		);
		if (overflow) error.errorId = AIError.create(AIError.Flag.ContextOverflow);
		outer.push({ type: "error", reason: "error", error });
	}
	void run().catch(error => {
		if (signal?.aborted) {
			outer.push({
				type: "error",
				reason: "aborted",
				error: { ...createProviderErrorMessage(virtual, "Aborted"), stopReason: "aborted" },
			});
		} else outer.fail(error);
	});
	return outer;
}
