import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { Settings } from "../../src/config/settings";
import type { AgentStorageApi } from "../../src/session/agent-storage";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";
import { spotlightSessionAccess } from "../../src/spotlight/access";
import { SPOTLIGHT_CLOUD_ORIGIN, SpotlightClient, spotlightAccess } from "../../src/spotlight/client";
import { peekStencilAuth } from "../../src/stencil/credential";

const CLOUD_ISSUER = "https://auth.stencil.so";
const CLOUD_SPOTLIGHT_URL = `${SPOTLIGHT_CLOUD_ORIGIN}/v1/spotlight`;

/** A structurally valid, unsigned JWT so the preflight can read its `iss`/`sub` claims. */
function jwt(iss: string, sub: string): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode({ iss, sub })}.signature`;
}

/** Seed an auth store whose credential rows follow the given access tokens, in order. */
async function storageWith(accessTokens: readonly string[]): Promise<AuthStorage> {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	for (const [index, access] of accessTokens.entries()) {
		await store.saveOAuth(STREAM_AUTH_PROVIDER, {
			access,
			refresh: `refresh-${index}`,
			expires: Date.now() + 3_600_000,
			accountId: `account-${index}`,
			email: `account-${index}@example.com`,
		});
	}
	const storage = new AuthStorage(store);
	await storage.credentials.reload();
	return storage;
}

describe("Spotlight Cloud credential preflight", () => {
	test("accepts the Cloud login when a private-issuer login is stored first", async () => {
		const privateToken = jwt("https://auth.example.com", "private-account");
		const cloudToken = jwt(CLOUD_ISSUER, "cloud-account");
		const storage = await storageWith([privateToken, cloudToken]);
		try {
			// `get` returns the first row, so a first-row-only preflight would miss the Cloud login.
			expect(storage.credentials.list(STREAM_AUTH_PROVIDER)[0]?.credential).toMatchObject({
				type: "oauth",
				access: privateToken,
			});
			expect(peekStencilAuth(storage, {}, "spotlight-cloud")).toEqual({
				status: "present",
				token: cloudToken,
			});
		} finally {
			storage.close();
		}
	});

	test("stays missing when every login is from a private issuer", async () => {
		const storage = await storageWith([jwt("https://auth.example.com", "private-account")]);
		try {
			expect(peekStencilAuth(storage, {}, "spotlight-cloud")).toEqual({ status: "missing" });
		} finally {
			storage.close();
		}
	});

	test("accepts a Cloud login whose issuer carries a trailing slash, as the Cloud resolver does", async () => {
		const token = jwt(`${CLOUD_ISSUER}/`, "cloud-account");
		const storage = await storageWith([token]);
		try {
			expect(peekStencilAuth(storage, {}, "spotlight-cloud")).toEqual({ status: "present", token });
		} finally {
			storage.close();
		}
	});

	test("the request skips a refused first Cloud login and uses the later account", async () => {
		const refused = jwt(CLOUD_ISSUER, "refused-account");
		const usable = jwt(CLOUD_ISSUER, "usable-account");
		const auth = await storageWith([refused, usable]);
		const cache = new Map<string, string>();
		const storage = {
			getCache: (key: string) => cache.get(key) ?? null,
			setCache: (key: string, value: string) => void cache.set(key, value),
		} as unknown as AgentStorageApi;
		const savedKey = Bun.env.STENCIL_CLOUD_API_KEY;
		const savedIssuer = Bun.env.STENCIL_AUTH_URL;
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		delete Bun.env.STENCIL_AUTH_URL;
		try {
			// Record the first login's refusal at the same endpoint and in the same verdict cache the request uses.
			await new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credential: { resolve: async () => refused, close() {} } as never,
				storage,
				fetch: (async () =>
					Response.json(
						{ error: "forbidden", message: "no Spotlight access" },
						{ status: 403 },
					)) as unknown as typeof fetch,
			}).probeAccess();
			const seen: string[] = [];
			const client = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					seen.push(new Headers(init?.headers).get("authorization") ?? "");
					return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
				}) as unknown as typeof fetch,
			});
			await client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } });
			expect(seen).toEqual([`Bearer ${usable}`]);
		} finally {
			if (savedKey === undefined) delete Bun.env.STENCIL_CLOUD_API_KEY;
			else Bun.env.STENCIL_CLOUD_API_KEY = savedKey;
			if (savedIssuer === undefined) delete Bun.env.STENCIL_AUTH_URL;
			else Bun.env.STENCIL_AUTH_URL = savedIssuer;
			auth.close();
		}
	});

	test("a later granted account does not reorder the stored login order", async () => {
		const unresolved = jwt(CLOUD_ISSUER, "unresolved-account");
		const grantedToken = jwt(CLOUD_ISSUER, "granted-account");
		const auth = await storageWith([unresolved, grantedToken]);
		const cache = new Map<string, string>();
		const storage = {
			getCache: (key: string) => cache.get(key) ?? null,
			setCache: (key: string, value: string) => void cache.set(key, value),
		} as unknown as AgentStorageApi;
		const settings = Settings.isolated(
			{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
			{ storage },
		);
		const savedKey = Bun.env.STENCIL_CLOUD_API_KEY;
		const savedIssuer = Bun.env.STENCIL_AUTH_URL;
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		delete Bun.env.STENCIL_AUTH_URL;
		try {
			// Only the later login is known to work; the first has no verdict yet.
			await new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credential: { resolve: async () => grantedToken, close() {} } as never,
				storage,
				fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
			}).probeAccess();
			expect(spotlightAccess(CLOUD_SPOTLIGHT_URL, grantedToken, storage)).toBe("granted");
			// The preflight reports the first login's open verdict, not the later grant.
			expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("unknown");
			const seen: string[] = [];
			const client = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					seen.push(new Headers(init?.headers).get("authorization") ?? "");
					return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
				}) as unknown as typeof fetch,
			});
			await client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } });
			// Both the request and the preflight keep the earlier account: a later grant does not jump the queue.
			expect(seen).toEqual([`Bearer ${unresolved}`]);
		} finally {
			if (savedKey === undefined) delete Bun.env.STENCIL_CLOUD_API_KEY;
			else Bun.env.STENCIL_CLOUD_API_KEY = savedKey;
			if (savedIssuer === undefined) delete Bun.env.STENCIL_AUTH_URL;
			else Bun.env.STENCIL_AUTH_URL = savedIssuer;
			auth.close();
		}
	});

	test("a 402 for the first Cloud login lets the next access check try a later account", async () => {
		const refused = jwt(CLOUD_ISSUER, "refused-account");
		const usable = jwt(CLOUD_ISSUER, "usable-account");
		const auth = await storageWith([refused, usable]);
		const cache = new Map<string, string>();
		const storage = {
			getCache: (key: string) => cache.get(key) ?? null,
			setCache: (key: string, value: string) => void cache.set(key, value),
		} as unknown as AgentStorageApi;
		const settings = Settings.isolated(
			{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
			{ storage },
		);
		const savedKey = Bun.env.STENCIL_CLOUD_API_KEY;
		const savedIssuer = Bun.env.STENCIL_AUTH_URL;
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		delete Bun.env.STENCIL_AUTH_URL;
		try {
			const denied = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credential: { resolve: async () => refused, close() {} } as never,
				storage,
				fetch: (async () =>
					Response.json(
						{ error: "plan_required", message: "no active plan" },
						{ status: 402 },
					)) as unknown as typeof fetch,
			});
			await denied.probeAccess();
			// The refused login must not hide the second, whose verdict is still open.
			expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("unknown");
			const granted = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					expect(init?.method).toBe("GET");
					expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${usable}`);
					return new Response(null, { status: 204 });
				}) as unknown as typeof fetch,
			});
			await granted.probeAccess();
			expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("granted");
		} finally {
			if (savedKey === undefined) delete Bun.env.STENCIL_CLOUD_API_KEY;
			else Bun.env.STENCIL_CLOUD_API_KEY = savedKey;
			if (savedIssuer === undefined) delete Bun.env.STENCIL_AUTH_URL;
			else Bun.env.STENCIL_AUTH_URL = savedIssuer;
			auth.close();
		}
	});
});
