import { $flag, logger } from "@oh-my-pi/pi-utils";
import { COMPANY_RETRIEVAL_MODELS } from "../config/company-models";
import { COMPANY_PROVIDER_ID, getCompanyConfig, isCompanyLaneActive } from "../config/company-provider";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiProviderOptions } from "./config";
import {
	cfgMnemopiEmbeddingApiKey,
	cfgMnemopiEmbeddingApiUrl,
	cfgMnemopiEmbeddingInputType,
	cfgMnemopiEmbeddingModel,
	cfgMnemopiEmbeddingQueryPrefix,
	cfgMnemopiEmbeddingVariant,
	cfgMnemopiNoEmbeddings,
} from "./settings";

function skip(reason: string): undefined {
	logger.info("Company embedding defaults skipped", { component: "company-embeddings", reason });
	return undefined;
}

/**
 * Use the independently configured vector service in the startup company
 * snapshot only when Mnemopi embeddings are enabled and unconfigured.
 * The chat endpoint and bearer never participate in vector routing.
 */
export function getCompanyEmbeddingDefaults(settings: Settings): Partial<MnemopiProviderOptions> | undefined {
	if (!isCompanyLaneActive() || cfgMemoryBackend.get(settings) !== "mnemopi") return undefined;
	if (cfgMnemopiNoEmbeddings.get(settings) || Bun.env.MNEMOPI_NO_EMBEDDINGS) return undefined;
	const companyAllowed = () => !cfgDisabledProviders.get(settings).includes(COMPANY_PROVIDER_ID);
	if (!companyAllowed()) return skip("provider_disabled");
	const embedding = getCompanyConfig()?.embeddings;
	if (!embedding) return skip("company_embedding_unavailable");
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
						: $flag("MNEMOPI_EMBEDDINGS_VIA_API")
							? "api_routing_requested"
							: undefined;
	if (overrideReason) return skip(overrideReason);
	// An explicitly configured variant is a user-chosen local model too; only the
	// schema default yields to the company lane.
	if (settings.isConfigured(cfgMnemopiEmbeddingVariant)) return skip("explicit_variant");
	if (
		settings.isConfigured(cfgMnemopiEmbeddingInputType) ||
		settings.isConfigured(cfgMnemopiEmbeddingQueryPrefix) ||
		Bun.env.MNEMOPI_EMBEDDING_INPUT_TYPE ||
		Bun.env.MNEMOPI_EMBEDDING_QUERY_PREFIX
	) {
		return skip("explicit_embedding_options");
	}
	const embeddingModel = COMPANY_RETRIEVAL_MODELS[0].id;
	logger.info("Company embedding defaults applied", {
		component: "company-embeddings",
		model: embeddingModel,
		source: "startup_snapshot",
	});
	return {
		embeddingModel,
		embeddingApiUrl: embedding.baseUrl,
		embeddingApiKey: () => embedding.apiKey,
		embeddings: {
			allowRemote: baseUrl => baseUrl === embedding.baseUrl && companyAllowed(),
			// The automatic company lane must not leave its configured gateway.
			requestRedirect: () => "error",
			requestMaxAttempts: 4,
		},
	};
}
