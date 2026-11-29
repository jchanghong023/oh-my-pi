import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import {
	COMPANY_PROVIDER_ID,
	getCompanyConfig,
	getCompanyConfigError,
	setCompanyOfflineEnabled,
} from "./company-provider";
import { cfgDisabledProviders } from "./model-settings";
import type { Settings } from "./settings";

// These are retrieval models, not Anthropic Messages models or tool-calling agents.
export const COMPANY_RETRIEVAL_MODELS = [
	{ id: "Qwen3-Embedding-8B", type: "embedding", input: ["text"], contextWindow: 32768, dimensions: 4096 },
	{ id: "Qwen3-Reranker-8B", type: "rerank", input: ["text"], contextWindow: 32768 },
	{ id: "Qwen3-VL-Embedding-2B", type: "embedding", input: ["text", "image"], contextWindow: 32768, dimensions: 2048 },
	{ id: "Qwen3-VL-Reranker-2B", type: "rerank", input: ["text", "image"], contextWindow: 32768 },
] as const;

/** Process default for company chat rows whose KDL declares no context window;
 * the KDL carries the deployed per-model limits, including Qwen3.8-27B's 256K. */
export const COMPANY_OFFLINE_CONTEXT_WINDOW = 204_800;

/**
 * Model roles OMP_OFFLINE fills in for this process when the company provider
 * is usable and the role is otherwise unconfigured — fork contract; existing
 * role config and explicit CLI model arguments always win.
 */
export const COMPANY_OFFLINE_ROLE_DEFAULTS: Readonly<Record<string, string>> = {
	default: "company/GLM-5.3-public",
	smol: "company/Qwen3.8-27B",
	tiny: "company/Qwen3.6-35B-A3B",
	commit: "company/Qwen3.6-35B-A3B",
	task: "company/Qwen3.8-27B",
	vision: "company/Qwen3.8-27B",
	advisor: "company/Qwen3.8-27B",
	plan: "company/GLM-5.3-public",
	slow: "company/GLM-5.3-public",
};

let chatModels: Model<"anthropic-messages">[] | undefined;
const contextWindowKey = "omp.company-models.contextWindow";

/** Set before registry initialization; workers inherit this process-only override. */
export function setCompanyChatContextWindow(contextWindow: number): void {
	if (getEnvironmentData(contextWindowKey) === contextWindow) return;
	setEnvironmentData(contextWindowKey, contextWindow);
	chatModels = undefined;
}

/** Prepare the shared snapshot and context window before any model registry consumes them. */
export async function initializeCompanyModelLane(offline: boolean): Promise<string | undefined> {
	await setCompanyOfflineEnabled(offline);
	if (!offline) return undefined;
	setCompanyChatContextWindow(COMPANY_OFFLINE_CONTEXT_WINDOW);
	return getCompanyConfigError();
}

const restoreCompanyRoleDefaults = new WeakMap<Settings, () => void>();

/**
 * Prepare the process model lane before any model selection: the company lane
 * only follows OMP_OFFLINE (never the one-shot `--offline` setting), and its
 * role defaults apply only while the lane is usable. Explicit roles and manual
 * model selection always win; defaults are never persisted.
 */
export async function initializeModelLane(
	settings?: Settings,
	offline: boolean = isCompanyOffline(),
	onWarning?: (message: string) => void,
): Promise<boolean> {
	const companyError = await initializeCompanyModelLane(offline);
	if (!offline) {
		const restore = settings && restoreCompanyRoleDefaults.get(settings);
		if (settings) restoreCompanyRoleDefaults.delete(settings);
		restore?.();
		return false;
	}
	if (companyError) {
		onWarning?.(companyError);
	} else if (settings && !restoreCompanyRoleDefaults.has(settings) && canUseCompanyModels(settings)) {
		restoreCompanyRoleDefaults.set(settings, settings.installModelRoleDefaults(COMPANY_OFFLINE_ROLE_DEFAULTS));
	}
	return true;
}

export function canUseCompanyModels(settings: Settings): boolean {
	return getCompanyConfig() !== undefined && !cfgDisabledProviders.get(settings).includes(COMPANY_PROVIDER_ID);
}

export function getCompanyChatModelIds(): string[] {
	return getCompanyConfig() ? seedModels(COMPANY_PROVIDER_ID).map(model => model.id) : [];
}

export function getCompanyChatModels(): Model<"anthropic-messages">[] {
	const config = getCompanyConfig();
	if (!config) return [];
	return (chatModels ??= seedModels<"anthropic-messages">(COMPANY_PROVIDER_ID).map(spec =>
		buildModel({
			...spec,
			// KDL limits are authoritative; the lane default only fills rows without one.
			contextWindow:
				spec.contextWindow ??
				(getEnvironmentData(contextWindowKey) as number | undefined) ??
				COMPANY_OFFLINE_CONTEXT_WINDOW,
			baseUrl: config.baseUrl,
		}),
	));
}
