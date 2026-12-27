/**
 * Who may call Spotlight, in one place: the auxiliary-model policy gate, clients built on it, and what is known of a
 * session's access without the network. Shaping, `find`, compaction, and `omp spot` all go through these.
 */
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth, peekStencilAuthTokens, type StencilCredential } from "../stencil/credential";
import {
	clearSpotlightDenial,
	effectiveSpotlightUrl,
	SPOTLIGHT_CLOUD_ORIGIN,
	type SpotlightAccess,
	SpotlightClient,
	spotlightAccess,
} from "./client";
import { cfgSpotlightExperimentEnabled, cfgSpotlightModel, cfgSpotlightTimeoutMs, cfgSpotlightUrl } from "./settings";

/**
 * The policy that prevents Spotlight requests to `url`, if any. The public Stencil Cloud origin requires
 * `spotlight.experiment.enabled`; company offline mode (`OMP_OFFLINE`) forbids that origin at every call site and takes
 * precedence over the setting. Explicitly configured custom gateways are not gated by the public experiment setting
 * and remain usable under `OMP_OFFLINE`. `models.noSpotlight` / `models.offline` forbid requests too, except to the
 * public Spotlight endpoint for a session whose model Stencil itself serves (`sessionProvider` is `stencil`).
 */
export function spotlightDenialReason(
	settings: Settings,
	sessionProvider?: string,
	url = cfgSpotlightUrl.get(settings),
): "OMP_OFFLINE" | "spotlight.experiment.enabled" | "models.noSpotlight" | "models.offline" | undefined {
	const destination = effectiveSpotlightUrl(url);
	const publicCloud = URL.parse(destination)?.origin === SPOTLIGHT_CLOUD_ORIGIN;
	if (publicCloud && isCompanyOffline()) return "OMP_OFFLINE";
	if (publicCloud && !cfgSpotlightExperimentEnabled.get(settings)) return "spotlight.experiment.enabled";
	if (destination === `${SPOTLIGHT_CLOUD_ORIGIN}/v1/spotlight` && sessionProvider === "stencil") return undefined;
	if (cfgNoSpotlight.get(settings)) return "models.noSpotlight";
	if (cfgOffline.get(settings)) return "models.offline";
	return undefined;
}

export function spotlightAllowed(settings: Settings, sessionProvider?: string, url?: string): boolean {
	return spotlightDenialReason(settings, sessionProvider, url) === undefined;
}

/** Options for {@link createSpotlightClient}. */
export interface CreateSpotlightClientOptions {
	/** Provider of the session's model, read per request; omitted outside a session. */
	sessionProvider?: () => string | undefined;
	/** The agent session id, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	/** An explicit credential; omit to let the client resolve one for its configured origin. */
	credential?: StencilCredential;
	/** Session auth store borrowed by a client-created credential, so it is neither reopened nor closed here. */
	credentialStorage?: AuthStorage;
	/** Defaults to `spotlight.timeoutMs`. */
	timeoutMs?: number;
	/** Shaping and `find` belong to the experiment even when using a custom gateway. */
	requireExperiment?: boolean;
}

/**
 * A {@link SpotlightClient} on `settings`' endpoint and model, gated per request by {@link spotlightAllowed}, sharing
 * access verdicts with every omp process through agent.db.
 */
export function createSpotlightClient(settings: Settings, options: CreateSpotlightClientOptions = {}): SpotlightClient {
	const url = effectiveSpotlightUrl(cfgSpotlightUrl.get(settings));
	const storage = settings.getStorage();
	return new SpotlightClient({
		url,
		model: cfgSpotlightModel.get(settings),
		timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		credential: options.credential,
		credentialStorage: options.credentialStorage,
		allowRequest: () =>
			(!options.requireExperiment || cfgSpotlightExperimentEnabled.get(settings)) &&
			spotlightAllowed(settings, options.sessionProvider?.(), url),
		sessionId: options.sessionId,
		storage,
		...(storage && { probeLockPath: `${getAgentDbPath(settings.getAgentDir())}.spotlight-access` }),
	});
}

/** Lets an explicit Spotlight request retry the configured endpoint's preferred account despite a cached refusal. */
export function forgetSpotlightDenial(settings: Settings, authStorage: AuthStorage): void {
	const url = effectiveSpotlightUrl(cfgSpotlightUrl.get(settings));
	const scope = URL.parse(url)?.origin === SPOTLIGHT_CLOUD_ORIGIN ? "spotlight-cloud" : "spotlight-gateway";
	const auth = peekStencilAuth(authStorage, process.env, scope);
	if (auth.status !== "present" || !auth.token) return;
	clearSpotlightDenial(url, auth.token, settings.getStorage());
}

/** What is known, without the network, of whether Spotlight serves a session; see {@link spotlightSessionAccess}. */
export type SpotlightSessionAccess = "granted" | "unknown" | "unavailable";

/**
 * What is known, without hitting the network, of whether Spotlight serves this session:
 * - `unavailable`: {@link spotlightAllowed} forbids it, no credential exists for the configured origin (a dedicated
 *   Cloud key or a validated Cloud login on the public endpoint, `STENCIL_API_KEY` on a gateway), or every available
 *   credential was refused (403 `waitlisted`/`forbidden`, or a 402).
 * - `granted`: permitted, and the account's verdict ({@link spotlightAccess}, shared through agent.db) grants it.
 * - `unknown`: permitted and credentialed, but no verdict for the account stands.
 */
export function spotlightSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): SpotlightSessionAccess {
	const url = effectiveSpotlightUrl(cfgSpotlightUrl.get(settings));
	if (!spotlightAllowed(settings, sessionProvider, url)) return "unavailable";
	const storage = settings.getStorage();
	let access: SpotlightAccess;
	if (URL.parse(url)?.origin === SPOTLIGHT_CLOUD_ORIGIN) {
		access = spotlightAccess(url, peekStencilAuthTokens(authStorage, env), storage);
	} else {
		const auth = peekStencilAuth(authStorage, env, "spotlight-gateway");
		if (auth.status === "missing") return "unavailable";
		if (auth.status === "unknown" || !auth.token) return "unknown";
		access = spotlightAccess(url, auth.token, storage);
	}
	return access === "denied" ? "unavailable" : access;
}
