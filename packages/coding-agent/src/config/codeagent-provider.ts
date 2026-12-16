import * as AIError from "@oh-my-pi/pi-ai/error";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createInitialAssistantMessage } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { isCompanyOffline, isUnexpectedSocketCloseMessage, logger } from "@oh-my-pi/pi-utils";
import { windowsSystemProgram } from "../utils/windows-system-program";

export const CODEAGENT_PROVIDER_ID = "codeagent";
export const CODEAGENT_TOKEN_VALUE = "JCH_CODEAGENT3_X_AUTH_TOKEN";
const CODEAGENT_SAFE_ERROR_MESSAGE = "CodeAgent request failed";
const CODEAGENT_AUTH_ERROR_MESSAGE = "CodeAgent authentication was rejected";
const RETRY_HINT_PATTERN = /\bretry-after-ms=\d+\b/;
// Same wording the shared provider forwarder uses, so stream-stall handling
// downstream (mid-stream continuation, abort & retry) recognises it.
const STREAM_STALL_MESSAGE = "Provider stream stalled while waiting for the next event";
const SAFE_TRANSPORT_MESSAGES: Record<string, true> = {
	"OpenAI completions stream stalled while waiting for the next event": true,
	"OpenAI completions stream closed before a finish_reason was received": true,
	"Request was aborted": true,
	"Request was aborted.": true,
};

/** The registry token and raw provider bodies must never reach a terminal event or result. */
function safeCodeAgentErrorMessage(message: string | undefined, authFailed: boolean): string {
	if (
		!authFailed &&
		message &&
		(SAFE_TRANSPORT_MESSAGES[message] === true || isUnexpectedSocketCloseMessage(message))
	) {
		return message;
	}
	const safe = authFailed ? CODEAGENT_AUTH_ERROR_MESSAGE : CODEAGENT_SAFE_ERROR_MESSAGE;
	const retryHint = message?.match(RETRY_HINT_PATTERN)?.[0];
	return retryHint ? `${safe} ${retryHint}` : safe;
}

function safeCodeAgentError(message: AssistantMessage): AssistantMessage {
	return {
		...message,
		errorMessage: safeCodeAgentErrorMessage(
			message.errorMessage,
			AIError.is(message.errorId, AIError.Flag.AuthFailed),
		),
	};
}

/** 直接查询当前用户注册表；绝不使用进程环境变量中的 Token 快照。 */
export function readCodeAgentRegistryToken(): string | undefined {
	if (process.platform !== "win32" || isCompanyOffline()) return undefined;
	try {
		const result = Bun.spawnSync(
			[windowsSystemProgram("reg.exe"), "query", "HKCU\\Environment", "/v", CODEAGENT_TOKEN_VALUE],
			{ stdout: "pipe", stderr: "ignore", timeout: 2000 },
		);
		if (result.exitCode !== 0) return undefined;
		const match = result.stdout.toString().match(/^[\t ]*JCH_CODEAGENT3_X_AUTH_TOKEN[\t ]+REG_SZ[\t ]+(\S[^\r\n]*)/m);
		return match?.[1] || undefined;
	} catch {
		return undefined;
	}
}

export class CodeAgentTokenCache {
	#token: string | undefined;
	constructor(private readonly readToken: () => string | undefined = readCodeAgentRegistryToken) {
		this.refresh();
	}
	get token(): string | undefined {
		return this.#token;
	}
	refresh(): string | undefined {
		try {
			const token = this.readToken();
			// 读取失败或无效值不清空已缓存的凭据，也不记录异常载荷。
			if (token && !/[\r\n\0]/.test(token)) this.#token = token;
		} catch {}
		return this.#token;
	}
}

let cache: CodeAgentTokenCache | undefined;
let models: Model<"openai-completions">[] | undefined;
const codeAgentSeed = seedModels<"openai-completions">(CODEAGENT_PROVIDER_ID);

export function getCodeAgentModels(): Model<"openai-completions">[] {
	return (models ??= codeAgentSeed.map(spec => buildModel(spec)));
}

/** 注册表快照在正常 registry 启动读取一次；旧会话与旧模型对象共享活缓存。 */
export function initializeCodeAgentProvider(initialCache?: CodeAgentTokenCache): void {
	if (initialCache) cache = initialCache;
	if (!cache) {
		cache = new CodeAgentTokenCache();
		logger.info("CodeAgent credential cache initialized", {
			provider: CODEAGENT_PROVIDER_ID,
			available: !!cache.token,
		});
	}
	setProviderHooks(CODEAGENT_PROVIDER_ID, {
		stream: (model, context, options) =>
			streamCodeAgent(
				model as Model<"openai-completions">,
				context,
				options as OpenAICompletionsOptions,
				(cache ??= new CodeAgentTokenCache()),
			),
	});
}

/** 认证失败时仅刷新后续请求使用的凭据，不重发当前请求。 */
export function streamCodeAgent(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions | undefined,
	tokenCache: CodeAgentTokenCache,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	void (async () => {
		const token = tokenCache.token;
		const baseFetch = options?.fetch ?? fetch;
		// 传输层或格式兜底若尝试再次发送，本次请求只能在网络层被拒绝。
		let dispatched = false;
		// 本次请求的认证拒绝只触发一次注册表重读。
		let refreshed = false;
		// 钩子绕过共享转发器后必须自己实现它的中止语义：F5（Abort & retry）
		// 中止 `stallSignal`，本地传输随之中止并以可重试的流停顿错误结束，
		// 而不是让旧请求继续跑到结束或超时。
		const stall = new AbortController();
		let stalled = false;
		const onStall = () => {
			stalled = true;
			stall.abort();
		};
		const stallSignal = options?.stallSignal;
		if (stallSignal?.aborted) onStall();
		else stallSignal?.addEventListener("abort", onStall, { once: true });
		// 调用方自己的中止保持原样：只有 F5 的停顿才是可重试的终端错误。
		const stallOwnsTerminal = () => stalled && !options?.signal?.aborted;
		const signal = stallSignal
			? options?.signal
				? AbortSignal.any([options.signal, stall.signal])
				: stall.signal
			: options?.signal;
		try {
			const inner = streamOpenAICompletions(model, context, {
				...options,
				signal,
				apiKey: NO_AUTH_SENTINEL,
				// CodeAgent 只允许凭据刷新层决定后续请求，传输层与空响应层都不重放本次请求。
				maxHttpAttempts: 1,
				acceptEmptyResponse: true,
				// 供应商错误体可能回显注册表 Token：在落盘/上报前统一替换为安全原因。
				redactErrors: true,
				fetch: async (input, init) => {
					if (dispatched) throw new Error("CodeAgent request replay is disabled");
					dispatched = true;
					const headers = new Headers(init?.headers);
					headers.delete("authorization");
					headers.delete("x-api-key");
					headers.delete("api-key");
					headers.delete("x-auth-token");
					if (token) headers.set("x-auth-token", token);
					return baseFetch(input, { ...init, headers, redirect: "error" });
				},
			});
			for await (const event of inner) {
				if (event.type === "error") {
					// 本地中止产生的 aborted 事件由下面的停顿错误取代。
					if (stallOwnsTerminal()) continue;
					if (
						event.reason !== "aborted" &&
						!options?.signal?.aborted &&
						!refreshed &&
						AIError.is(event.error.errorId, AIError.Flag.AuthFailed)
					) {
						refreshed = true;
						const next = tokenCache.refresh();
						logger.info("CodeAgent credentials reloaded after authentication failure", {
							provider: CODEAGENT_PROVIDER_ID,
							token_changed: next !== token,
						});
					}
					if (event.reason !== "aborted") {
						outer.push({ ...event, error: safeCodeAgentError(event.error) });
						continue;
					}
				}
				outer.push(event);
			}
			const result = await inner.result();
			if (stallOwnsTerminal() && result.stopReason === "aborted") {
				const stalledResult = createInitialAssistantMessage(model.api, model.provider, model.id);
				stalledResult.stopReason = "error";
				stalledResult.errorId = AIError.classify(new AIError.StreamTimeoutError(STREAM_STALL_MESSAGE), model.api);
				stalledResult.errorMessage = STREAM_STALL_MESSAGE;
				outer.push({ type: "error", reason: "error", error: stalledResult });
				outer.end(stalledResult);
				return;
			}
			outer.end(result.stopReason === "error" ? safeCodeAgentError(result) : result);
		} finally {
			stallSignal?.removeEventListener("abort", onStall);
		}
	})().catch(() => {
		// 不向调用者或日志透传可能包含 Token 的底层异常。
		outer.fail(new Error("CodeAgent request failed"));
	});
	return outer;
}
