import { Database } from "bun:sqlite";
import { expect, test, vi } from "bun:test";
import { openAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import {
	type ApiKeyCredential,
	type AuthCredential,
	AuthStorage,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import { SealedCredentialError } from "@oh-my-pi/pi-ai/error";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const key = (value: string): ApiKeyCredential => ({ type: "api_key", key: value, source: "login" });
const offlineOptions = {
	usageProviderResolver: () => undefined,
	rankingStrategyResolver: () => undefined,
};

async function seed(dbPath: string, provider: string, credential: AuthCredential, cipher?: vault.CredentialCipher) {
	const writer = new SqliteAuthCredentialStore(new Database(dbPath), { cipher, encrypt: cipher !== undefined });
	try {
		await writer.upsertAuthCredential(provider, credential);
	} finally {
		writer.close();
	}
}

test("web search and disabled logins stay in their profile's credential database", async () => {
	await using dir = await TempDir.create("pi-profile-search-");
	await withEnv({ EXA_API_KEY: undefined, OMP_AUTH_ENCRYPT: "0", OMP_OFFLINE: undefined }, async () => {
		const { store: workStore } = await openAuthCredentialStore({ agentDir: dir.join("work"), brokerConfig: null });
		const work = new AuthStorage(workStore, offlineOptions);
		try {
			const { store: homeStore } = await openAuthCredentialStore({ agentDir: dir.join("home"), brokerConfig: null });
			const home = new AuthStorage(homeStore, offlineOptions);
			try {
				await home.credentials.upsert("exa", key("home-exa"));
				await work.credentials.upsert("exa", key("work-exa"));
				await work.credentials.upsert("opencode-go", key("work-model"));
				expect(await home.keys.get("exa")).toBe("home-exa");
				expect(await work.keys.get("exa")).toBe("work-exa");
				// Auth export reads the unfiltered list.
				expect(homeStore.listAuthCredentials().map(row => row.credential)).toEqual([key("home-exa")]);

				const [model] = work.credentials.list("opencode-go");
				await work.credentials.disable(model!.id, "revoked work-model");
				expect((await work.credentials.listDisabled()).map(row => row.cause)).toEqual(["revoked work-model"]);
				expect(await home.credentials.listDisabled()).toEqual([]);
			} finally {
				home.close();
			}
		} finally {
			work.close();
		}
	});
});

test("named credential isolation persists a refreshed MCP grant for another running instance of only that profile", async () => {
	await using dir = await TempDir.create("pi-profile-mcp-refresh-");
	const mcp = "mcp_oauth:https://example.invalid/mcp";
	const workPath = dir.join("work.db");
	const workGrant: OAuthCredential = { type: "oauth", access: "work-access", refresh: "work-refresh", expires: 0 };
	const homeGrant = { ...workGrant, access: "home-access", refresh: "home-refresh" };
	await seed(workPath, mcp, workGrant);

	const open = (localPath: string) =>
		new AuthStorage(new SqliteAuthCredentialStore(new Database(localPath)), offlineOptions);
	const work = open(workPath);
	const workPeer = open(workPath);
	const home = open(":memory:");
	try {
		await home.credentials.reload();
		await home.credentials.set(mcp, homeGrant);
		await work.credentials.reload();
		await workPeer.credentials.reload();
		expect(workPeer.credentials.get(mcp)).toEqual(workGrant);

		const fresh = { access: "fresh-access", refresh: "fresh-refresh", expires: Date.now() + 60_000 };
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			await work.oauth.refreshStored(mcp, {
				credentialId: work.credentials.list(mcp)[0]!.id,
				observedCredential: workGrant,
				credentialFromRow: credential => credential,
				refresh: async () => fresh,
			});
		});

		await workPeer.credentials.poll();
		expect(workPeer.credentials.get(mcp)).toEqual({ type: "oauth", ...fresh });
		await home.credentials.poll();
		expect(home.credentials.get(mcp)).toEqual(homeGrant);
	} finally {
		home.close();
		workPeer.close();
		work.close();
	}
});

test("disabling a rejected MCP grant leaves other local credentials intact", async () => {
	const mcp = "mcp_oauth:https://example.invalid/mcp";
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const auth = new AuthStorage(local, offlineOptions);
	const grant: OAuthCredential = { type: "oauth", access: "work-access", refresh: "work-refresh", expires: 0 };
	const cause = "oauth refresh failed: invalid_grant";
	try {
		await local.upsertAuthCredential(mcp, grant);
		await local.upsertAuthCredential("opencode-go", key("local-model"));
		await auth.credentials.reload();

		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			await auth.oauth.refreshStored(mcp, {
				credentialId: auth.credentials.list(mcp)[0]!.id,
				observedCredential: grant,
				credentialFromRow: credential => credential,
				refresh: async () => {
					throw new Error("invalid_grant");
				},
				isDefinitiveFailure: error => error instanceof Error && error.message === "invalid_grant",
				disabledCause: () => cause,
			});
		});

		await auth.credentials.reload();
		expect(auth.credentials.get(mcp)).toBeUndefined();
		expect((await auth.credentials.listDisabled(mcp)).map(row => row.cause)).toEqual([cause]);
		expect(auth.credentials.get("opencode-go")).toEqual(key("local-model"));
	} finally {
		auth.close();
	}
});

test("a running profile recovers its sealed web search login when the vault becomes available", async () => {
	await using dir = await TempDir.create("pi-profile-vault-");
	const dbPath = dir.join("agent.db");
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(5));
	await seed(dbPath, "exa", key("work-exa"), cipher);

	const loadCipher = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
	let now = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	try {
		await withEnv({ EXA_API_KEY: undefined, OMP_OFFLINE: undefined }, async () => {
			const local = new SqliteAuthCredentialStore(new Database(dbPath));
			const auth = new AuthStorage(local, offlineOptions);
			try {
				await local.unlock({ encrypt: "auto" });
				await auth.credentials.reload();
				await expect(auth.keys.getWithCredential("exa")).rejects.toBeInstanceOf(SealedCredentialError);
				loadCipher.mockResolvedValue(cipher);
				now += 60_000;
				expect(await auth.keys.get("exa")).toBe("work-exa");
			} finally {
				auth.close();
			}
		});
	} finally {
		clock.mockRestore();
		loadCipher.mockRestore();
	}
});

test("live usage probes the current logins after another process changes them", async () => {
	await using dir = await TempDir.create("pi-profile-live-usage-");
	const provider = "anthropic";
	const dbPath = dir.join("agent.db");
	const writer = new SqliteAuthCredentialStore(new Database(dbPath));
	const seen: (string | undefined)[] = [];
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(params) {
			seen.push(params.credential.accessToken);
			return { provider, fetchedAt: Date.now(), limits: [] };
		},
	};
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(dbPath)), {
		...offlineOptions,
		usageProviderResolver: candidate => (candidate === provider ? usageProvider : undefined),
	});
	const login: OAuthCredential = {
		type: "oauth",
		access: "initial-usage-access",
		refresh: "synthetic-refresh",
		expires: Date.now() + 3_600_000,
		email: "quota@example.com",
	};
	try {
		await withEnv(
			{ ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined, OMP_OFFLINE: undefined },
			async () => {
				await auth.credentials.reload();
				const options = { provider, background: true };
				await writer.upsertAuthCredential(provider, login);
				await auth.usage.reports(options);
				expect(seen).toEqual([login.access]);

				await writer.upsertAuthCredential(provider, { ...login, access: "updated-usage-access" });
				await auth.usage.invalidate(provider);
				await auth.usage.reports(options);
				expect(seen).toEqual([login.access, "updated-usage-access"]);

				await writer.deleteAuthCredentials(provider, "signed out");
				await auth.usage.invalidate(provider);
				expect(await auth.usage.reports(options)).toEqual([]);
				expect(seen).toEqual([login.access, "updated-usage-access"]);
			},
		);
	} finally {
		auth.close();
		writer.close();
	}
});

test("manual usage refresh keeps the last report during a custom endpoint hold", async () => {
	const provider = "anthropic";
	let now = Date.now();
	let calls = 0;
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(_params, context) {
			if (++calls === 2) {
				context.onRateLimit?.("3600");
				return null;
			}
			return {
				provider,
				fetchedAt: now,
				limits: [
					{
						id: "monthly",
						label: "Monthly",
						scope: { provider, shared: true },
						amount: { unit: "percent", usedFraction: 0.2 },
					},
				],
			};
		},
	};
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		...offlineOptions,
		usageProviderResolver: candidate => (candidate === provider ? usageProvider : undefined),
	});
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	try {
		await auth.credentials.set(provider, {
			type: "oauth",
			access: "synthetic-access",
			refresh: "synthetic-refresh",
			expires: now + 86_400_000,
			email: "quota@example.com",
		});
		const options = { provider, baseUrlResolver: () => "https://gateway.example:8443" };
		const first = await auth.usage.reports(options);
		expect(first?.[0]?.limits[0]?.amount.usedFraction).toBe(0.2);
		now += 10 * 60_000;
		await auth.usage.reports(options);
		expect(calls).toBe(2);

		await auth.usage.invalidate(provider);
		expect(await auth.usage.reports(options)).toEqual(first);
		expect(calls).toBe(2);

		now += 3_600_001;
		expect((await auth.usage.reports(options))?.[0]?.fetchedAt).toBe(now);
		expect(calls).toBe(3);
	} finally {
		clock.mockRestore();
		auth.close();
	}
});
