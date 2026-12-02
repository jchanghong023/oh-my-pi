import { isIP } from "node:net";
import * as path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { MessageContent } from "@langchain/core/messages";
import { type AuthGatewayRouter, createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import type { ResolvedThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { isCompanyOffline } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { ChatOpenAI, type ChatOpenAICallOptions, type ChatOpenAIFields } from "@langchain/openai";
import { COMPANY_OFFLINE_ROLE_DEFAULTS, initializeModelLane } from "../config/company-models";
import { COMPANY_PROVIDER_ID, getCompanyConfig, getCompanyConfigError } from "../config/company-provider";
import { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	pickDefaultAvailableModel,
	resolveAllowedModels,
	resolveCliModel,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { bindEffects } from "../config/registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import type { AuthStorage } from "../session/auth-storage";
import { cfgProvidersThinkingProbe } from "../session/settings";
import { getProviderSemaphore } from "../task/provider-concurrency";
import {
	concreteThinkingLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** Keep LangChain's streamed usage estimate local, including on its delegated chat models. */
export class OfflineOpenWikiChatModel extends ChatOpenAI {
	readonly #tokenizer: Tokenizer | undefined;

	constructor(fields: ChatOpenAIFields | undefined, tokenizer?: Tokenizer) {
		super(fields);
		this.#tokenizer = tokenizer;
		// ChatOpenAI delegates generation; overriding only the outer model would still let
		// the completions delegate download a tokenizer after each cold streamed invocation.
		this.completions.getNumTokens = this.getNumTokens;
		this.responses.getNumTokens = this.getNumTokens;
	}

	override withConfig(config: Partial<ChatOpenAICallOptions>): OfflineOpenWikiChatModel {
		// bindTools calls withConfig. LangChain's implementation explicitly constructs
		// a plain ChatOpenAI, discarding this subclass and the local delegate counters.
		const model = new OfflineOpenWikiChatModel(this.fields, this.#tokenizer);
		model.defaultOptions = { ...this.defaultOptions, ...config };
		return model;
	}

	#countText(text: string): number {
		return this.#tokenizer?.countTokens(text, "upperbound") ?? Buffer.byteLength(text);
	}

	override getNumTokens = async (content: MessageContent): Promise<number> => {
		if (typeof content === "string") return this.#countText(content);
		let tokens = 0;
		for (const part of content) {
			if (typeof part === "string") tokens += this.#countText(part);
			else if (part.type === "text" && "text" in part && typeof part.text === "string") {
				tokens += this.#countText(part.text);
			}
		}
		return tokens;
	};
}

type OpenWikiModelRole = "default" | "plan";
type OpenWikiModelScope = { cwd: string; agentDir: string };

interface OpenWikiModelPreview {
	/** Origin of the selector, or conditional/default selection when none is configured. */
	source: "selector" | "default-role" | "plan-role" | "company-default" | "automatic";
	/** The requested selector or configured role value, not a verified model ID. */
	selector?: string;
	/** Why the runtime model cannot be determined by this read-only preview. */
	reason: string;
}

/** Preview both roles without opening credentials or validating the runtime lane. */
export async function previewOpenWikiModels(
	scope: OpenWikiModelScope,
	pageSelector?: string,
	plannerSelector = pageSelector,
): Promise<{ page: OpenWikiModelPreview; planner: OpenWikiModelPreview }> {
	const settings = await Settings.loadReadOnly(scope);
	// OMP_OFFLINE installs these as process defaults at runtime; preview only
	// reports the conditional fallback and never reads Claude/auth state.
	const companyDefaults = isCompanyOffline() ? COMPANY_OFFLINE_ROLE_DEFAULTS : undefined;
	// Capture the configured values before defaults fill absent roles: a role
	// cleared with `null` stays undefined, while an absent one gains the
	// conditional company value.
	const pageConfigured = settings.getModelRole("default");
	const planConfigured = plannerSelector === undefined ? settings.getModelRole("plan") : undefined;
	const restoreDefaults = companyDefaults ? settings.installModelRoleDefaults(companyDefaults) : undefined;
	try {
		const page = previewModelSelection(
			pageSelector,
			"default",
			pageConfigured,
			pageConfigured ? undefined : settings.getModelRole("default"),
		);
		const plan =
			plannerSelector === undefined
				? {
						configured: planConfigured,
						company: planConfigured ? undefined : settings.getModelRole("plan"),
					}
				: undefined;
		const planner =
			plannerSelector !== pageSelector || plan?.configured || plan?.company
				? previewModelSelection(plannerSelector, "plan", plan?.configured, plan?.company)
				: page;
		return { page, planner };
	} finally {
		restoreDefaults?.();
	}
}

function previewModelSelection(
	selector: string | undefined,
	role: OpenWikiModelRole,
	roleValue: string | undefined,
	companyDefault: string | undefined,
): OpenWikiModelPreview {
	if (selector !== undefined) {
		if (!selector.trim()) throw new Error("OpenWiki model selector cannot be empty");
		return {
			source: "selector",
			selector,
			reason: "Unverified selector; the model is resolved at runtime using the model registry and availability.",
		};
	}

	if (roleValue) {
		return {
			source: `${role}-role`,
			selector: roleValue,
			reason: `Unverified ${role} role; the model is resolved at runtime using the model registry and availability.`,
		};
	}

	if (companyDefault) {
		return {
			source: "company-default",
			selector: companyDefault,
			reason: `Conditional OMP_OFFLINE ${role} default; used only if the company lane is valid at runtime. No credentials were checked.`,
		};
	}

	return {
		source: "automatic",
		reason:
			"No default role is configured; the model is selected automatically at runtime based on availability and runtime defaults.",
	};
}

export interface OpenWikiModel {
	model: BaseChatModel;
	modelId: string;
	/** Resolve the planner after runtime defaults, sharing model discovery and credentials. */
	createPlannerModel(selector?: string): Promise<OpenWikiModel>;
	dispose(): void;
}

interface OpenWikiModelRuntime {
	settings: Settings;
	storage: AuthStorage;
	registry: ModelRegistry;
	offline: boolean;
	signal?: AbortSignal;
}

interface OpenWikiModelSelection {
	selector: string | undefined;
	model: Model<Api>;
	thinkingLevel: ResolvedThinkingLevel | undefined;
	offlineOrigin?: string;
}

// Offline inference must use a transport that honors the gateway's fetch hook.
const offlineHttpApis = new Set<Api>([
	"anthropic-messages",
	"azure-openai-responses",
	"google-generative-ai",
	"ollama-chat",
	"openai-completions",
	"openai-responses",
	"openrouter",
]);

// Cloud metadata services share loopback/private ranges but are never inference
// endpoints; reject them explicitly before the local/private address check.
const OFFLINE_METADATA_HOSTS = new Set([
	"169.254.169.254",
	"fd00:ec2::254",
	"fd20:ce::254",
	"metadata.google.internal",
]);

function normalizeInferenceHost(hostname: string): string {
	return hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

/** Cloud metadata services share private ranges but never serve inference. */
function isMetadataInferenceHost(hostname: string): boolean {
	const host = normalizeInferenceHost(hostname);
	// 169.254/16 carries IMDS and ECS endpoints, never a model.
	return OFFLINE_METADATA_HOSTS.has(host) || (isIP(host) === 4 && host.startsWith("169.254."));
}

function isPrivateInferenceHost(hostname: string): boolean {
	const host = normalizeInferenceHost(hostname);
	if (isMetadataInferenceHost(host)) return false;
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (isIP(host) === 4) {
		const [a, b] = host.split(".").map(Number);
		return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
	}
	if (isIP(host) === 6) {
		return host === "::1" || /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host);
	}
	return false;
}

/**
 * Offline inference stays on the company's validated HTTP(S) origin or an
 * explicit HTTP(S) loopback/private address; redirects are disabled by the
 * request transport below, so the origin cannot change mid-response.
 */
function getOfflineModelOrigin(model: Model<Api>, offline: boolean): string | undefined {
	if (!offline || !offlineHttpApis.has(model.api)) return undefined;
	const url = URL.parse(model.baseUrl);
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
		return undefined;
	if (isMetadataInferenceHost(url.hostname)) return undefined;
	if (model.provider === COMPANY_PROVIDER_ID) {
		// Pin the company lane to the same validated origin the registry uses;
		// an explicitly configured intranet HTTP endpoint is as valid as HTTPS.
		const companyUrl = URL.parse(getCompanyConfig()?.baseUrl ?? "");
		if (!companyUrl || isMetadataInferenceHost(companyUrl.hostname)) return undefined;
		return url.origin === companyUrl.origin ? companyUrl.origin : undefined;
	}
	return isPrivateInferenceHost(url.hostname) ? url.origin : undefined;
}

/** Create an OMP-backed OpenWiki model with its own request lifetime. */
export function createOpenWikiModel(
	scope: OpenWikiModelScope,
	selector?: string,
	signal?: AbortSignal,
): Promise<OpenWikiModel> {
	return untilAborted(signal, () => initializeOpenWikiModel(scope, selector, signal));
}

async function initializeOpenWikiModel(
	scope: OpenWikiModelScope,
	selector: string | undefined,
	signal?: AbortSignal,
): Promise<OpenWikiModel> {
	const settings = await Settings.loadIsolated(scope);
	signal?.throwIfAborted();
	const agentDir = settings.getAgentDir();
	const releaseEffects = bindEffects(settings);
	let storage: AuthStorage | undefined;
	const disposeRuntime = () => {
		try {
			storage?.close();
		} finally {
			releaseEffects();
		}
	};
	try {
		const offline = await initializeModelLane(settings);
		signal?.throwIfAborted();
		storage = await discoverAuthStorage(agentDir, { settings });
		signal?.throwIfAborted();
		const registry = new ModelRegistry(storage, path.join(agentDir, "models.yml"), { settings });
		await registry.hydrateCredentialScopedModelCaches();
		signal?.throwIfAborted();
		await loadCliExtensionProviders(registry, settings, scope.cwd);
		signal?.throwIfAborted();
		await registry.refresh(offline ? "offline" : "online-if-uncached");
		signal?.throwIfAborted();
		const runtime = { settings, storage, registry, offline, signal };
		const selection = await resolveModelSelection(selector, runtime);
		return await createRuntimeModel(selection, runtime, disposeRuntime);
	} catch (error) {
		disposeRuntime();
		throw error;
	}
}

async function resolveModelSelection(
	selector: string | undefined,
	runtime: OpenWikiModelRuntime,
	role: OpenWikiModelRole = "default",
): Promise<OpenWikiModelSelection> {
	const { settings, registry } = runtime;
	let selected: Model<Api> | undefined;
	let thinkingLevel: ConfiguredThinkingLevel | undefined;
	let offlineOrigin: string | undefined;
	if (selector !== undefined) {
		if (!selector.trim()) throw new Error("OpenWiki model selector cannot be empty");
		const resolved = resolveCliModel({ cliModel: selector, modelRegistry: registry, settings });
		if (resolved.error || !resolved.model) throw new Error(resolved.error ?? `No model matches "${selector}"`);
		selected = resolved.model;
		thinkingLevel = resolved.thinkingLevel;
	} else {
		const allowed = await resolveAllowedModels(registry, settings, getModelMatchPreferences(settings));
		const roleValue = settings.getModelRole(role);
		if (roleValue) {
			const resolved = resolveModelRoleValue(roleValue, allowed, { settings });
			if (!resolved.model) throw new Error(`OpenWiki ${role} role model ${roleValue} is unavailable`);
			selected = resolved.model;
			thinkingLevel = resolved.thinkingLevel;
		} else {
			const pick = (models: Model<Api>[]) =>
				pickDefaultAvailableModel(models, provider => registry.hasConcreteAuth(provider));
			selected = pick(allowed);
			if (runtime.offline) {
				let candidates = allowed;
				while (selected && !(offlineOrigin = getOfflineModelOrigin(selected, runtime.offline))) {
					runtime.signal?.throwIfAborted();
					const rejected = selected;
					candidates = candidates.filter(
						model => model.api !== rejected.api || model.baseUrl !== rejected.baseUrl,
					);
					selected = pick(candidates);
				}
			}
			if (!selected)
				throw new Error(
					getCompanyConfigError() ??
						(runtime.offline
							? "No intranet model available for offline OpenWiki; configure an intranet or company model"
							: "No default model available; configure the default role or model authentication"),
				);
		}
	}
	if (runtime.offline && !(offlineOrigin ??= getOfflineModelOrigin(selected, runtime.offline))) {
		throw new Error(
			`Offline OpenWiki requires company or loopback inference for ${formatModelStringWithRouting(selected)}`,
		);
	}
	runtime.signal?.throwIfAborted();
	return {
		selector,
		model: selected,
		thinkingLevel: resolveThinkingLevelForModel(selected, concreteThinkingLevel(thinkingLevel)),
		offlineOrigin,
	};
}

async function createRuntimeModel(
	selection: OpenWikiModelSelection,
	runtime: OpenWikiModelRuntime,
	disposeRuntime?: () => void,
): Promise<OpenWikiModel> {
	const { settings, storage, registry } = runtime;
	const { selector, model: selectedModel, thinkingLevel, offlineOrigin } = selection;
	let router: AuthGatewayRouter | undefined;
	const lifetime = new AbortController();
	const modelSignal = runtime.signal ? AbortSignal.any([runtime.signal, lifetime.signal]) : lifetime.signal;
	try {
		const modelId = formatModelStringWithRouting(selectedModel);
		if (selectedModel.supportsTools === false) throw new Error(`Model ${modelId} does not support tool calling`);
		const initialKey = await untilAborted(modelSignal, () =>
			registry.getApiKey(selectedModel, undefined, { signal: modelSignal }),
		);
		modelSignal.throwIfAborted();
		if (!initialKey) throw new Error(`No credential available for model ${modelId}`);

		router = createAuthGatewayRouter({
			storage,
			resolveModel: id => (id === modelId ? selectedModel : undefined),
			fetch: offlineOrigin
				? async (input, init) => {
						const url = new URL(input instanceof Request ? input.url : input);
						if (url.origin !== offlineOrigin) {
							throw new Error(
								`Offline OpenWiki blocked a request outside the company or loopback endpoint for ${modelId}`,
							);
						}
						return fetch(input, { ...init, redirect: "error" });
					}
				: undefined,
			credentials: {
				resolve: (model, sessionId, signal, serviceTier) =>
					registry.getApiKeyWithCredentialForProvider(model.provider, sessionId, {
						baseUrl: model.baseUrl,
						modelId: model.id,
						signal,
						serviceTier,
					}),
				resolver: (model, sessionId, initialKey) =>
					registry.resolver(model.provider, {
						sessionId,
						baseUrl: model.baseUrl,
						modelId: model.id,
						initialKey,
					}),
			},
			thinkingProbe: cfgProvidersThinkingProbe.get(settings),
			preserveAssistantToolTurns: true,
		});
		const activeRouter = router;
		const inProcessFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const signal = AbortSignal.any([request.signal, modelSignal]);
			const routed = new Request(request, { signal });
			const semaphore = getProviderSemaphore(settings, selectedModel.provider);
			if (!semaphore) return activeRouter.route(routed, "openwiki");
			await semaphore.acquire(signal);
			try {
				const response = await activeRouter.route(routed, "openwiki");
				if (!response.body) {
					semaphore.release();
					return response;
				}
				const { readable, writable } = new TransformStream<Uint8Array>();
				const heldResponse = new Response(readable, response);
				const release = () => semaphore.release();
				void response.body.pipeTo(writable, { signal }).then(release, release);
				return heldResponse;
			} catch (error) {
				semaphore.release();
				throw error;
			}
		};
		const reasoningEffort = shouldDisableReasoning(thinkingLevel) ? "none" : toReasoningEffort(thinkingLevel);
		const fields: ChatOpenAIFields = {
			model: modelId,
			apiKey: "embedded",
			configuration: { baseURL: "http://openwiki.internal/v1", fetch: inProcessFetch },
			streaming: true,
			supportsStrictToolCalling: false,
			// OMP IDs are provider-qualified; bypass LangChain's model-name-based reasoning detection.
			modelKwargs: reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : undefined,
			maxRetries: 0,
		};
		const model = offlineOrigin
			? new OfflineOpenWikiChatModel(fields, selectedModel.tokenizer ? new Tokenizer(selectedModel) : undefined)
			: new ChatOpenAI(fields);
		let disposed = false;
		return {
			model,
			modelId,
			async createPlannerModel(plannerSelector = selector) {
				if (plannerSelector === selector && (selector !== undefined || !settings.getModelRole("plan"))) return this;
				const planner = await untilAborted(modelSignal, () =>
					resolveModelSelection(plannerSelector, runtime, "plan"),
				);
				if (thinkingLevel === planner.thinkingLevel && routedModelsAreEqual(selectedModel, planner.model))
					return this;
				return createRuntimeModel(planner, runtime);
			},
			dispose() {
				if (disposed) return;
				disposed = true;
				lifetime.abort();
				activeRouter.close();
				disposeRuntime?.();
			},
		};
	} catch (error) {
		lifetime.abort();
		router?.close();
		throw error;
	}
}
