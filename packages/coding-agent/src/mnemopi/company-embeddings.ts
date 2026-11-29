import type { ApiKeyResolver } from "@oh-my-pi/pi-ai";
import { envTruthy } from "@oh-my-pi/pi-mnemopi/util/env";
import { logger } from "@oh-my-pi/pi-utils";
import { COMPANY_RETRIEVAL_MODELS } from "../config/company-models";
import { COMPANY_PROVIDER_ID, getCompanyConfig, isCompanyLaneActive } from "../config/company-provider";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import type { MnemopiProviderOptions } from "./config";
import {
	cfgMnemopiEmbeddingApiKey,
	cfgMnemopiEmbeddingApiUrl,
	cfgMnemopiEmbeddingModel,
	cfgMnemopiEmbeddingVariant,
} from "./settings";

const cachedCompanyToken: ApiKeyResolver = () => getCompanyConfig()?.token;

/** Only the official host and its existing www alias use OpenRouter's default routing rules. */
function isOpenRouterEmbeddingUrl(baseUrl: string): boolean {
	try {
		const { hostname } = new URL(baseUrl);
		return hostname === "openrouter.ai" || hostname === "www.openrouter.ai";
	} catch {
		return false;
	}
}

function skip(reason: string): undefined {
	logger.info("Company embedding defaults skipped", { component: "company-embeddings", reason });
	return undefined;
}

/**
 * Company-lane embedding defaults: the text embedding model and gateway of the
 * startup company snapshot, used only when the user configured no vector
 * endpoint, model, credentials, variant, or generic API route. Explicit vector
 * configuration stays authoritative, so company credentials are never sent to
 * a user-provided address.
 */
export function getCompanyEmbeddingDefaults(settings: Settings): Partial<MnemopiProviderOptions> | undefined {
	const laneActive = isCompanyLaneActive();
	if (!laneActive) return undefined;
	const companyAllowed = () => !cfgDisabledProviders.get(settings).includes(COMPANY_PROVIDER_ID);
	if (!companyAllowed()) return skip("provider_disabled");
	const config = getCompanyConfig();
	if (!config) return skip("company_unavailable");
	// Explicit vector configuration remains authoritative; never send company credentials to its URL.
	const model = cfgMnemopiEmbeddingModel.get(settings)?.trim();
	const modelConfigured = model ? true : settings.isConfigured(cfgMnemopiEmbeddingModel);
	const genericApiUrl = Bun.env.OPENROUTER_BASE_URL;
	const genericUrlRoutesToApi =
		genericApiUrl !== undefined && genericApiUrl !== "" && !isOpenRouterEmbeddingUrl(genericApiUrl);
	// Generic API keys are shared with other providers; only a custom generic URL or
	// Mnemopi's explicit API-routing flag makes them embedding configuration here.
	const overrideReason = modelConfigured
		? "explicit_model"
		: settings.isConfigured(cfgMnemopiEmbeddingApiUrl)
			? "explicit_url"
			: settings.isConfigured(cfgMnemopiEmbeddingApiKey)
				? "explicit_credentials"
				: Bun.env.MNEMOPI_EMBEDDING_API_URL
					? "environment_url"
					: Bun.env.MNEMOPI_EMBEDDING_API_KEY
						? "environment_credentials"
						: genericUrlRoutesToApi
							? "generic_api_gateway"
							: envTruthy("MNEMOPI_EMBEDDINGS_VIA_API")
								? "generic_api_requested"
								: undefined;
	if (overrideReason) return skip(overrideReason);
	// An explicitly configured variant is a user-chosen local model too; only the
	// schema default yields to the company lane.
	if (settings.isConfigured(cfgMnemopiEmbeddingVariant)) return skip("explicit_variant");
	const embeddingModel = COMPANY_RETRIEVAL_MODELS[0].id;
	logger.info("Company embedding defaults applied", {
		component: "company-embeddings",
		model: embeddingModel,
		source: "startup_snapshot",
	});
	return {
		embeddingModel,
		embeddingApiUrl: config.embeddingBaseUrl,
		embeddingApiKey: cachedCompanyToken,
		embeddings: {
			allowRemote: companyAllowed,
			// The automatic company lane must not leave its configured gateway.
			requestRedirect: () => "error",
			requestMaxAttempts: 4,
		},
	};
}
