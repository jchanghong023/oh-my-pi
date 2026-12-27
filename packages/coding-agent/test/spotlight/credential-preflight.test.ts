import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { Settings } from "../../src/config/settings";
import type { AgentStorageApi } from "../../src/session/agent-storage";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";
import { spotlightSessionAccess } from "../../src/spotlight/access";
import { PLAN_RECHECK_MS, SPOTLIGHT_CLOUD_ORIGIN, SpotlightClient, spotlightAccess } from "../../src/spotlight/client";
import { peekStencilAuth } from "../../src/stencil/credential";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { saveEnv } from "../helpers/t-coding-agen-41";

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

	async function withLogins(tokens: string[], run: (auth: AuthStorage, storage: AgentStorageApi) => Promise<void>) {
		const auth = await storageWith(tokens);
		const cache = new Map<string, string>();
		const storage = {
			getCache: (key: string) => cache.get(key) ?? null,
			setCache: (key: string, value: string) => void cache.set(key, value),
		} as unknown as AgentStorageApi;
		const restore = saveEnv(["STENCIL_CLOUD_API_KEY", "STENCIL_AUTH_URL"]);
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		delete Bun.env.STENCIL_AUTH_URL;
		try {
			await run(auth, storage);
		} finally {
			restore();
			auth.close();
		}
	}

	async function rank(auth: AuthStorage, storage: AgentStorageApi) {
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
		return seen;
	}

	test("the request skips a refused first Cloud login and uses the later account", async () => {
		const refused = jwt(CLOUD_ISSUER, "refused-account");
		const usable = jwt(CLOUD_ISSUER, "usable-account");
		await withLogins([refused, usable], async (auth, storage) => {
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
			expect(await rank(auth, storage)).toEqual([`Bearer ${usable}`]);
		});
	});

	test("a later granted account does not reorder the stored login order", async () => {
		const unresolved = jwt(CLOUD_ISSUER, "unresolved-account");
		const grantedToken = jwt(CLOUD_ISSUER, "granted-account");
		await withLogins([unresolved, grantedToken], async (auth, storage) => {
			const settings = Settings.isolated(
				{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
				{ storage },
			);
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
			// Both the request and the preflight keep the earlier account: a later grant does not jump the queue.
			expect(await rank(auth, storage)).toEqual([`Bearer ${unresolved}`]);
		});
	});

	test("a 402 for the first Cloud login lets the next access check try a later account", async () => {
		const refused = jwt(CLOUD_ISSUER, "refused-account");
		const usable = jwt(CLOUD_ISSUER, "usable-account");
		await withLogins([refused, usable], async (auth, storage) => {
			const settings = Settings.isolated(
				{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
				{ storage },
			);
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
		});
	});

	test.each(["probe", "rank"])("a later Cloud login recovers from 402 on the next %s after payment", async trigger => {
		const forbidden = jwt(CLOUD_ISSUER, "forbidden-account");
		const paid = jwt(CLOUD_ISSUER, "paying-account");
		await withLogins([forbidden, paid], async (auth, storage) => {
			const settings = Settings.isolated(
				{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
				{ storage },
			);
			const seen: string[][] = [];
			let subscribed = false;
			const recheckStarted = Promise.withResolvers<void>();
			const client = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
					seen.push([init!.method!, token]);
					if (token === forbidden) return Response.json({ error: "forbidden" }, { status: 403 });
					if (!subscribed) return Response.json({ error: "plan_required" }, { status: 402 });
					if (init?.method === "GET") {
						recheckStarted.resolve();
						return new Response(null, { status: 204 });
					}
					return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
				}) as unknown as typeof fetch,
			});
			const rank = () => client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } });
			const start = Date.now();
			await client.probeAccess();
			await client.probeAccess();
			expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("unavailable");
			await expect(rank()).rejects.toMatchObject({ status: 403 });
			expect(seen).toEqual([
				["GET", forbidden],
				["GET", paid],
			]);

			subscribed = true;
			const clock = spyOn(Date, "now").mockReturnValue(start + PLAN_RECHECK_MS + 1_000);
			try {
				expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("unknown");
				if (trigger === "rank") {
					await expect(rank()).rejects.toMatchObject({ status: 403 });
					await recheckStarted.promise; // The ranking itself must start B's GET.
				}
				await client.probeAccess();
				expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("granted");
				expect((await rank()).scores).toEqual({ q: [1] });
				expect(seen.slice(2)).toEqual([
					["GET", paid],
					["POST", paid],
				]);
			} finally {
				clock.mockRestore();
			}
		});
	});

	test("infrequent checks recover a paid second login even when both logins are always due", async () => {
		const first = jwt(CLOUD_ISSUER, "unpaid");
		const second = jwt(CLOUD_ISSUER, "resubscribed");
		await withLogins([first, second], async (auth, storage) => {
			let paid = false;
			const client = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: asGlobalFetch((_input, init) =>
					paid && new Headers(init?.headers).get("authorization") === `Bearer ${second}`
						? new Response(null, { status: 204 })
						: Response.json({ error: "plan_required" }, { status: 402 }),
				),
			});
			const start = Date.now();
			const clock = spyOn(Date, "now").mockReturnValue(start);
			try {
				await client.probeAccess();
				await client.probeAccess();
				paid = true;
				for (const round of [1, 2]) {
					clock.mockReturnValue(start + round * (PLAN_RECHECK_MS + 1));
					await client.probeAccess();
				}
				expect(await rank(auth, storage)).toEqual([`Bearer ${second}`]);
			} finally {
				clock.mockRestore();
			}
		});
	});

	test("ranks with the usable login without waiting for a prior login's due payment check", async () => {
		const rechecking = jwt(CLOUD_ISSUER, "rechecking-account");
		const usable = jwt(CLOUD_ISSUER, "usable-account");
		await withLogins([rechecking, usable], async (auth, storage) => {
			const settings = Settings.isolated(
				{ "spotlight.experiment.enabled": true, "spotlight.url": CLOUD_SPOTLIGHT_URL },
				{ storage },
			);
			const rankers: string[] = [];
			const recheck = Promise.withResolvers<Response>();
			const recheckStarted = Promise.withResolvers<RequestInit>();
			let subscribed = false;
			const client = new SpotlightClient({
				url: CLOUD_SPOTLIGHT_URL,
				timeoutMs: 1_000,
				credentialStorage: auth,
				storage,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
					if (init?.method === "GET") {
						if (token === usable) return new Response(null, { status: 204 });
						if (!subscribed) return Response.json({ error: "plan_required" }, { status: 402 });
						recheckStarted.resolve(init);
						return recheck.promise;
					}
					rankers.push(token);
					return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
				}) as unknown as typeof fetch,
			});
			const rank = () => client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } });
			const start = Date.now();
			await client.probeAccess();
			await client.probeAccess();
			subscribed = true;
			const clock = spyOn(Date, "now").mockReturnValue(start + PLAN_RECHECK_MS + 1_000);
			try {
				expect(spotlightSessionAccess(settings, auth, "anthropic", {})).toBe("granted");
				expect((await rank()).scores).toEqual({ q: [1] });
				expect(rankers).toEqual([usable]);
				expect((await recheckStarted.promise).body).toBeUndefined();

				recheck.resolve(new Response(null, { status: 204 }));
				await client.probeAccess();
				await rank();
				expect(rankers).toEqual([usable, rechecking]);
			} finally {
				recheck.resolve(new Response(null, { status: 204 }));
				clock.mockRestore();
			}
		});
	});

	test.each([false, true])(
		"cold-probes the available login without awaiting a due recheck (running: %s)",
		async running => {
			const old = jwt(CLOUD_ISSUER, "slow-payment-check");
			const next = jwt(CLOUD_ISSUER, "cold-usable-account");
			await withLogins([old, next], async (auth, storage) => {
				using dir = TempDir.createSync("omp-spotlight-probes-");
				const release = Promise.withResolvers<void>();
				const checkingOld = Promise.withResolvers<void>();
				const firstProbe = Promise.withResolvers<string>();
				let rechecking = false;
				const options = {
					url: CLOUD_SPOTLIGHT_URL,
					timeoutMs: 1_000,
					storage,
					probeLockPath: dir.join("spotlight-access"),
					fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
						const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
						if (!rechecking) return Response.json({ error: "plan_required" }, { status: 402 });
						firstProbe.resolve(token);
						if (token === old) {
							checkingOld.resolve();
							await release.promise;
						}
						return new Response(null, { status: 204 });
					}) as unknown as typeof fetch,
				};
				const oldClient = new SpotlightClient({
					...options,
					credential: { resolve: async () => old, close() {} } as never,
				});
				const client = new SpotlightClient({ ...options, credentialStorage: auth });
				const start = Date.now();
				await oldClient.probeAccess();
				rechecking = true;
				const clock = spyOn(Date, "now").mockReturnValue(start + PLAN_RECHECK_MS + 1_000);
				let pastProbe: Promise<void> | undefined;
				let currentProbe: Promise<void> | undefined;
				try {
					if (running) {
						pastProbe = oldClient.probeAccess();
						await checkingOld.promise;
					}
					currentProbe = client.probeAccess();
					if (!running) expect(await firstProbe.promise).toBe(next);
					await currentProbe;
					expect(spotlightAccess(CLOUD_SPOTLIGHT_URL, next, storage)).toBe("granted");
					expect(spotlightAccess(CLOUD_SPOTLIGHT_URL, old, storage)).toBe("unknown");
					await checkingOld.promise;
				} finally {
					release.resolve();
					await currentProbe;
					await (pastProbe ?? oldClient.probeAccess());
					clock.mockRestore();
				}
			});
		},
	);
});
