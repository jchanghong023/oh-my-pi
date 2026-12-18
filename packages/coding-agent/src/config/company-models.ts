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

// The company lane's retrieval model, used for Mnemopi embeddings (not Anthropic
// Messages models or tool-calling agents).
export const COMPANY_RETRIEVAL_MODELS = [
	{ id: "Qwen3-Embedding-8B", type: "embedding", input: ["text"], contextWindow: 32768, dimensions: 4096 },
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
	default: "company/Deepseek-v4.1-Flash:high",
	smol: "company/Qwen3.8-27B:low",
	tiny: "company/Qwen3.6-35B-A3B:off",
	commit: "company/Qwen3.6-35B-A3B:low",
	task: "company/Deepseek-v4.1-Flash:high",
	vision: "company/Qwen3.8-27B:medium",
	advisor: "company/Qwen3.8-27B:xhigh",
	plan: "company/Deepseek-v4.1-Flash:xhigh",
	slow: "company/GLM-5.3-public:xhigh",
};

let chatModels: Model[] | undefined;

/** Prepare the shared offline snapshot before any model registry consumes it. */
export async function initializeCompanyModelLane(offline: boolean): Promise<string | undefined> {
	await setCompanyOfflineEnabled(offline);
	if (!offline) return undefined;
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
	if (companyError) onWarning?.(companyError);
	if (settings) {
		const restore = restoreCompanyRoleDefaults.get(settings);
		if (!offline || companyError || !canUseCompanyModels(settings)) {
			restoreCompanyRoleDefaults.delete(settings);
			restore?.();
		} else if (!restore) {
			restoreCompanyRoleDefaults.set(settings, settings.installModelRoleDefaults(COMPANY_OFFLINE_ROLE_DEFAULTS));
		}
	}
	return offline;
}

export function canUseCompanyModels(settings: Settings): boolean {
	return getCompanyConfig() !== undefined && !cfgDisabledProviders.get(settings).includes(COMPANY_PROVIDER_ID);
}

export function getCompanyChatModels(): Model[] {
	const config = getCompanyConfig();
	if (!config) return [];
	return (chatModels ??= seedModels(COMPANY_PROVIDER_ID).map(spec =>
		buildModel({
			...spec,
			// KDL limits are authoritative; the lane default only fills rows without one.
			contextWindow: spec.contextWindow ?? COMPANY_OFFLINE_CONTEXT_WINDOW,
			// Chat Completions appends /chat/completions; Messages handles /v1 itself.
			baseUrl:
				spec.api === "openai-completions" && !config.baseUrl.endsWith("/v1")
					? `${config.baseUrl}/v1`
					: config.baseUrl,
		}),
	));
}
