import {
	readSpotlightCloudApiKey,
	resolveSpotlightCloudOAuth,
	SPOTLIGHT_CLOUD_KEY_ENV,
} from "@oh-my-pi/pi-ai/auth/spotlight-cloud";
import { decodeJwtPayload } from "@oh-my-pi/pi-ai/registry/engine/common";
import { STREAM_AUTH_ENV, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";
import { ternStencilToken, ternStencilTokenState } from "./tern";

/** The only issuer accepted for a Stencil Cloud Spotlight login, matching the Cloud credential resolver. */
const SPOTLIGHT_CLOUD_ISSUER = "https://auth.stencil.so";

/** Which credential a {@link StencilCredential} or a preflight peek resolves. */
type StencilCredentialScope = "generic" | "spotlight-cloud" | "spotlight-gateway";

/** A login access token issued by the public Stencil Cloud issuer (with or without a trailing slash). */
function matchesCloudIssuer(accessToken: string): boolean {
	const tokenIssuer = decodeJwtPayload(accessToken)?.iss;
	return tokenIssuer === SPOTLIGHT_CLOUD_ISSUER || tokenIssuer === `${SPOTLIGHT_CLOUD_ISSUER}/`;
}

/** Synchronous view of whether a Stencil credential is available without performing I/O. */
export type StencilAuthPeek = { status: "present"; token?: string } | { status: "unknown" } | { status: "missing" };

/**
 * Every credential a `spotlight-cloud` lookup may present, in the order the resolver tries them: the dedicated Cloud
 * key first, then each cached OAuth login that claims the public issuer. Empty when the environment pins a private
 * issuer and no key exists, or no cached login qualifies.
 */
export function peekStencilAuthTokens(
	authStorage?: AuthStorage,
	env: Record<string, string | undefined> = process.env,
): string[] {
	const cloudKey = env[SPOTLIGHT_CLOUD_KEY_ENV]?.trim();
	if (cloudKey) return [cloudKey];
	const issuer = env.STENCIL_AUTH_URL?.trim().replace(/\/+$/, "");
	if (issuer && issuer !== SPOTLIGHT_CLOUD_ISSUER) return [];
	const tokens: string[] = [];
	for (const entry of authStorage?.credentials.list(STREAM_AUTH_PROVIDER) ?? []) {
		const credential = entry.credential;
		if (credential.type === "oauth" && matchesCloudIssuer(credential.access)) tokens.push(credential.access);
	}
	return tokens;
}

/**
 * Synchronously inspect whether a credential exists for `scope`, applying the same issuer and origin restrictions as
 * the resolver: a dedicated Cloud key or a validated Cloud login for the public endpoint, only `STENCIL_API_KEY` for a
 * custom gateway, and the generic Stencil auth cascade otherwise. A `present` token is the exact credential the client
 * will send, so its access verdict can be looked up.
 */
export function peekStencilAuth(
	authStorage?: AuthStorage,
	env: Record<string, string | undefined> = process.env,
	scope: StencilCredentialScope = "generic",
): StencilAuthPeek {
	if (scope === "spotlight-cloud") {
		const [token] = peekStencilAuthTokens(authStorage, env);
		return token ? { status: "present", token } : { status: "missing" };
	}
	if (scope === "spotlight-gateway") {
		const fromEnv = env[STREAM_AUTH_ENV]?.trim();
		return fromEnv ? { status: "present", token: fromEnv } : { status: "missing" };
	}
	const fromEnv = env[STREAM_AUTH_ENV]?.trim();
	if (fromEnv) return { status: "present", token: fromEnv };
	if (authStorage) {
		const source = authStorage.keys.source(STREAM_AUTH_PROVIDER);
		if (source) {
			const cred = authStorage.credentials.get(STREAM_AUTH_PROVIDER);
			const token = cred?.type === "oauth" ? cred.access : cred?.type === "api_key" ? cred.key : undefined;
			return { status: "present", token };
		}
	}
	const tern = ternStencilTokenState(env);
	if (tern.state === "token") return { status: "present", token: tern.token };
	if (tern.state === "unknown") return { status: "unknown" };
	return { status: "missing" };
}

/**
 * Bearer credential presented to Stencil services (`omp stream`, `omp clip`,
 * `omp skill`, Spotlight).
 *
 * `STENCIL_API_KEY` wins outright (debug and CI: `STENCIL_API_KEY=test omp
 * stream …`); otherwise the stencil.so credential stored by `/login` is used,
 * else, in a Tern pane, the account Tern is signed in to ({@link ternStencilToken}).
 * Re-resolved on every call so a refreshed access token is sent after a
 * reconnect. `resolve()` returns null when none exists.
 *
 * A scope restricts which credential may be used: the public Spotlight origin gets only the key or login explicitly
 * authorized for Stencil Cloud, and a custom gateway gets only its configured key. A borrowed store is used for
 * generic stencil.so lookups.
 */
export class StencilCredential {
	/** Borrowed session store (never closed by {@link close}). */
	readonly #borrowed?: AuthStorage;
	/**
	 * The store every call shares when no store was supplied, held while it is still being opened: concurrent first
	 * calls must not each open one, since only the store kept here is released by {@link close}, and any other keeps
	 * its broker stream, and the process, alive until it idles out.
	 */
	#storage?: Promise<AuthStorage>;
	readonly #scope: StencilCredentialScope;

	/** A scope selects which credential resolves; a borrowed store serves stencil.so lookups without being closed. */
	constructor(scope: StencilCredentialScope = "generic", authStorage?: AuthStorage) {
		this.#scope = scope;
		this.#borrowed = authStorage;
	}

	/** The store for stencil.so lookups, opened once and shared by concurrent first calls. */
	async #openStorage(): Promise<AuthStorage> {
		if (this.#borrowed) return this.#borrowed;
		const opening = (this.#storage ??= discoverAuthStorage());
		try {
			return await opening;
		} catch (error) {
			// A failed open is not kept: the next call tries again.
			if (this.#storage === opening) this.#storage = undefined;
			throw error;
		}
	}

	/**
	 * Resolve the credential to present. `isDenied` marks Cloud OAuth logins whose account Cloud already refused: the
	 * first eligible login not marked denied is used in stored order, so a known-denied account does not shadow a later
	 * usable one; when every login is denied the first comes back so the refusal surfaces. An explicit Cloud key still
	 * wins outright.
	 */
	async resolve(isDenied?: (accessToken: string) => boolean): Promise<string | null> {
		if (this.#scope === "spotlight-cloud") {
			const key = readSpotlightCloudApiKey();
			if (key) return key;
			const storage = await this.#openStorage();
			return (await resolveSpotlightCloudOAuth(storage, undefined, undefined, isDenied))?.accessToken ?? null;
		}
		const fromEnv = process.env[STREAM_AUTH_ENV]?.trim();
		if (fromEnv) return fromEnv;
		if (this.#scope === "spotlight-gateway") return null;
		const storage = await this.#openStorage();
		const token = (await storage.keys.get(STREAM_AUTH_PROVIDER))?.trim();
		return token || (await ternStencilToken());
	}

	/** Human guidance for a missing credential. */
	get missingMessage(): string {
		if (this.#scope === "spotlight-cloud") {
			return `Stencil Cloud requires a stencil.so login or ${SPOTLIGHT_CLOUD_KEY_ENV}`;
		}
		if (this.#scope === "generic") return StencilCredential.missingMessage;
		return `Set ${STREAM_AUTH_ENV} to the credential for the configured Spotlight gateway`;
	}

	static get missingMessage(): string {
		return `a stencil.so account is required: run omp and use /login → Stencil, sign in to Stencil in Tern, or set ${STREAM_AUTH_ENV}`;
	}

	/** Releases an owned auth store, once it has opened if a call is still opening it. */
	close(): void {
		const opening = this.#storage;
		this.#storage = undefined;
		opening?.then(
			storage => storage.close(),
			() => {},
		);
	}
}
