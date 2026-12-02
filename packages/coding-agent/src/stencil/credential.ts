import {
	readSpotlightCloudApiKey,
	resolveSpotlightCloudOAuth,
	SPOTLIGHT_CLOUD_KEY_ENV,
} from "@oh-my-pi/pi-ai/auth/spotlight-cloud";
import { STREAM_AUTH_ENV, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";

/**
 * Bearer credential presented to Stencil services (`omp stream`, `omp clip`,
 * `omp skill`).
 *
 * `STENCIL_API_KEY` wins outright (debug and CI: `STENCIL_API_KEY=test omp
 * stream …`); otherwise the stencil.so credential stored by `/login` is used
 * and re-resolved on every call so a refreshed access token is sent after a
 * reconnect. `resolve()` returns null when neither exists.
 */
export class StencilCredential {
	#storage?: AuthStorage;

	constructor(private readonly scope: "generic" | "spotlight-cloud" | "spotlight-gateway" = "generic") {}

	async resolve(): Promise<string | null> {
		if (this.scope === "spotlight-cloud") {
			const key = readSpotlightCloudApiKey();
			if (key) return key;
			this.#storage ??= await discoverAuthStorage();
			return (await resolveSpotlightCloudOAuth(this.#storage))?.accessToken ?? null;
		}
		const fromEnv = process.env[STREAM_AUTH_ENV]?.trim();
		if (fromEnv) return fromEnv;
		if (this.scope === "spotlight-gateway") return null;
		this.#storage ??= await discoverAuthStorage();
		const token = await this.#storage.keys.get(STREAM_AUTH_PROVIDER);
		return token?.trim() || null;
	}

	/** Human guidance for a missing credential. */
	get missingMessage(): string {
		if (this.scope === "spotlight-cloud") {
			return `Stencil Cloud requires a stencil.so login or ${SPOTLIGHT_CLOUD_KEY_ENV}`;
		}
		if (this.scope === "generic") return StencilCredential.missingMessage;
		return `Set ${STREAM_AUTH_ENV} to the credential for the configured Spotlight gateway`;
	}

	static get missingMessage(): string {
		return `a stencil.so account is required: run omp and use /login → Stencil, or set ${STREAM_AUTH_ENV}`;
	}

	close(): void {
		this.#storage?.close();
		this.#storage = undefined;
	}
}
