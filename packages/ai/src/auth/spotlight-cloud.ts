import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { AuthStorage } from "../auth-storage";
import { decodeJwtPayload } from "../registry/engine/common";
import type { OAuthAccess } from "./types";

export const SPOTLIGHT_CLOUD_KEY_ENV = "STENCIL_CLOUD_API_KEY";
const STENCIL_ISSUER = "https://auth.stencil.so";

/** Explicitly authorized for the fixed public Spotlight endpoint, never for a custom gateway. */
export function readSpotlightCloudApiKey(): string | undefined {
	return Bun.env[SPOTLIGHT_CLOUD_KEY_ENV]?.trim() || undefined;
}

/** Do not use provider API-key overrides or a login from a private Stencil issuer. */
export async function resolveSpotlightCloudOAuth(
	storage: AuthStorage,
	sessionId?: string,
	signal?: AbortSignal,
): Promise<OAuthAccess | undefined> {
	const issuer = Bun.env.STENCIL_AUTH_URL?.trim().replace(/\/+$/, "");
	if (issuer && issuer !== STENCIL_ISSUER) return undefined;
	const matchesCloudIssuer = (accessToken: string): boolean => {
		const tokenIssuer = decodeJwtPayload(accessToken)?.iss;
		return tokenIssuer === STENCIL_ISSUER || tokenIssuer === `${STENCIL_ISSUER}/`;
	};
	// Resolve only rows that already claim the public Stencil issuer, so an
	// unrelated private-issuer login is never refreshed (or soft-disabled) here.
	const credentialIds = storage.credentials
		.list(STREAM_AUTH_PROVIDER)
		.filter(entry => entry.credential.type === "oauth" && matchesCloudIssuer(entry.credential.access))
		.map(entry => entry.id);
	if (credentialIds.length === 0) return undefined;
	const candidates = await storage.oauth.accessAll(STREAM_AUTH_PROVIDER, { signal }, sessionId, credentialIds);
	for (const candidate of candidates) {
		if (!candidate.ok || !matchesCloudIssuer(candidate.accessToken)) continue;
		if (
			sessionId !== undefined &&
			candidate.credentialId !== undefined &&
			!storage.sessions.permits(STREAM_AUTH_PROVIDER, sessionId, candidate.credentialId)
		) {
			continue;
		}
		return candidate;
	}
	return undefined;
}
