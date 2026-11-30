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
	// Only Mnemopi's own embedding settings and environment variables count as vector
	// configuration; generic chat API endpoints and keys are not embedding setup.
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
						: envTruthy("MNEMOPI_EMBEDDINGS_VIA_API")
							? "api_routing_requested"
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
