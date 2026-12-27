import { Database } from "bun:sqlite";
import { expect, test, vi } from "bun:test";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { profileCredentialStore } from "@oh-my-pi/pi-ai/auth/profile-store";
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

test("web search uses and exports only the current profile's key while model logins are shared", async () => {
	await using dir = await TempDir.create("pi-profile-search-");
	const sharedPath = dir.join("default.db");
	await seed(sharedPath, "exa", key("default-exa"));
	const workStore = profileCredentialStore(
		new SqliteAuthCredentialStore(new Database(":memory:")),
		new SqliteAuthCredentialStore(new Database(sharedPath)),
	);
	const homeStore = profileCredentialStore(
		new SqliteAuthCredentialStore(new Database(":memory:")),
		new SqliteAuthCredentialStore(new Database(sharedPath)),
	);
	const work = new AuthStorage(workStore, offlineOptions);
	const home = new AuthStorage(homeStore, offlineOptions);
	try {
		await withEnv({ EXA_API_KEY: undefined, OMP_OFFLINE: undefined }, async () => {
			await work.credentials.reload();
			await home.credentials.reload();
			await work.credentials.upsert("exa", key("work-exa"));
			await work.credentials.upsert("opencode-go", key("shared-model"));
			expect(await work.keys.get("exa")).toBe("work-exa");
			expect(await home.keys.get("exa")).toBeUndefined();
			expect(await home.keys.get("opencode-go")).toBe("shared-model");

			// Auth export uses the unfiltered list, not a provider-specific lookup.
			expect(homeStore.listAuthCredentials().map(row => row.credential)).toEqual([key("shared-model")]);
			expect(workStore.listAuthCredentials("exa").map(row => row.credential)).toEqual([key("work-exa")]);
			await home.credentials.upsert("exa", key("home-exa"));
			expect(await home.keys.get("exa")).toBe("home-exa");
			expect(await work.keys.get("exa")).toBe("work-exa");
		});
	} finally {
		home.close();
		work.close();
	}
});

test("named credential isolation hides other profiles' disabled web keys and retired local model logins", async () => {
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const shared = new SqliteAuthCredentialStore(new Database(":memory:"));
	const auth = new AuthStorage(profileCredentialStore(local, shared), offlineOptions);
	try {
		for (const [store, provider, value] of [
			[local, "exa", "work-web"],
			[shared, "exa", "default-web"],
			[local, "opencode-go", "old-work-model"],
			[shared, "opencode-go", "shared-model"],
		] as const) {
			const [row] = await store.upsertAuthCredential(provider, key(value));
			await store.deleteAuthCredential(row!.id, `revoked ${value}`);
		}

		const causes = async (provider?: string) =>
			(await auth.credentials.listDisabled(provider)).map(row => row.cause).sort();
		expect(await causes()).toEqual(["revoked shared-model", "revoked work-web"]);
		expect(await causes("exa")).toEqual(["revoked work-web"]);
		expect(await causes("opencode-go")).toEqual(["revoked shared-model"]);
	} finally {
		auth.close();
	}
});

test("named credential isolation keeps logout of a legacy MCP grant away from a colliding model login", async () => {
	const mcp = "mcp_oauth_legacy";
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const shared = new SqliteAuthCredentialStore(new Database(":memory:"));
	const auth = new AuthStorage(profileCredentialStore(local, shared), offlineOptions);
	const grant = {
		type: "oauth",
		access: "work-access",
		refresh: "work-refresh",
		expires: Date.now() + 60_000,
	} as const;
	try {
		const [localRow] = await local.upsertAuthCredential(mcp, grant);
		const [sharedRow] = await shared.upsertAuthCredential("opencode-go", key("shared-model"));
		expect(localRow!.id).toBe(sharedRow!.id);
		await auth.credentials.reload();

		const [visible] = auth.credentials.list(mcp);
		expect(visible?.credential).toEqual(grant);
		expect(await auth.credentials.removeById(mcp, visible!.id)).toBe(true);

		await auth.credentials.reload();
		expect(auth.credentials.list(mcp)).toEqual([]);
		expect(auth.credentials.get("opencode-go")).toEqual(key("shared-model"));
	} finally {
		auth.close();
	}
});

test("named credential isolation persists a refreshed MCP grant for another running instance of only that profile", async () => {
	await using dir = await TempDir.create("pi-profile-mcp-refresh-");
	const mcp = "mcp_oauth:https://example.invalid/mcp";
	const workPath = dir.join("work.db");
	const sharedPath = dir.join("default.db");
	const workGrant: OAuthCredential = { type: "oauth", access: "work-access", refresh: "work-refresh", expires: 0 };
	const homeGrant = { ...workGrant, access: "home-access", refresh: "home-refresh" };
	await seed(workPath, mcp, workGrant);
	await seed(sharedPath, "opencode-go", key("shared-model"));

	const open = (localPath: string) =>
		new AuthStorage(
			profileCredentialStore(
				new SqliteAuthCredentialStore(new Database(localPath)),
				new SqliteAuthCredentialStore(new Database(sharedPath)),
			),
			offlineOptions,
		);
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
		expect(home.credentials.get("opencode-go")).toEqual(key("shared-model"));
	} finally {
		home.close();
		workPeer.close();
		work.close();
	}
});

test("named credential isolation disables a rejected MCP grant without disabling the colliding model login", async () => {
	const mcp = "mcp_oauth:https://example.invalid/mcp";
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const shared = new SqliteAuthCredentialStore(new Database(":memory:"));
	const auth = new AuthStorage(profileCredentialStore(local, shared), offlineOptions);
	const grant: OAuthCredential = { type: "oauth", access: "work-access", refresh: "work-refresh", expires: 0 };
	const cause = "oauth refresh failed: invalid_grant";
	try {
		const [localRow] = await local.upsertAuthCredential(mcp, grant);
		const [sharedRow] = await shared.upsertAuthCredential("opencode-go", key("shared-model"));
		expect(localRow!.id).toBe(sharedRow!.id);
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
		expect(auth.credentials.get("opencode-go")).toEqual(key("shared-model"));
	} finally {
		auth.close();
	}
});

test("a running named profile recovers shared and private sealed logins when the vault becomes available", async () => {
	await using dir = await TempDir.create("pi-profile-vault-");
	const localPath = dir.join("work.db");
	const sharedPath = dir.join("default.db");
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(5));
	await seed(localPath, "exa", key("work-exa"), cipher);
	await seed(sharedPath, "opencode-go", key("shared-model"), cipher);

	const loadCipher = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
	let now = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	try {
		await withEnv({ EXA_API_KEY: undefined, OPENCODE_API_KEY: undefined, OMP_OFFLINE: undefined }, async () => {
			const local = new SqliteAuthCredentialStore(new Database(localPath));
			const shared = new SqliteAuthCredentialStore(new Database(sharedPath));
			const auth = new AuthStorage(profileCredentialStore(local, shared), offlineOptions);
			try {
				await local.unlock({ encrypt: "auto" });
				await shared.unlock({ encrypt: "auto" });
				await auth.credentials.reload();
				for (const provider of ["opencode-go", "exa"]) {
					await expect(auth.keys.getWithCredential(provider)).rejects.toBeInstanceOf(SealedCredentialError);
				}
				loadCipher.mockResolvedValue(cipher);
				now += 60_000;
				expect(await auth.keys.get("opencode-go")).toBe("shared-model");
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

test.each(["auth_credentials", "user_secrets"] as const)(
	"opening shared storage in plaintext mode keeps already sealed %s protected",
	async table => {
		await using dir = await TempDir.create("pi-profile-preserve-sealed-");
		const dbPath = dir.join("default.db");
		const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(6));
		if (table === "auth_credentials") {
			await seed(dbPath, "opencode-go", key("saved-model"), cipher);
		} else {
			using db = new Database(dbPath);
			db.run("CREATE TABLE user_secrets (id TEXT PRIMARY KEY, data TEXT NOT NULL, salt TEXT)");
			const secret = cipher.seal("saved-private-secret");
			db.run("INSERT INTO user_secrets VALUES (?, ?, ?)", ["private", secret.data, secret.salt]);
		}

		const loadCipher = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
		try {
			const shared = await SqliteAuthCredentialStore.open(dbPath, { encrypt: false, preserveSealed: true });
			try {
				await shared.upsertAuthCredential("anthropic", key("new-model"));
				expect(shared.listAuthCredentials("anthropic")[0]?.credential).toEqual(key("new-model"));
			} finally {
				shared.close();
			}
			using db = new Database(dbPath, { readonly: true });
			const before = db.query<{ salt: string | null }, []>(`SELECT salt FROM ${table} ORDER BY id LIMIT 1`).get();
			expect(before?.salt).toEqual(expect.any(String));
			const after = db
				.query<{ salt: string | null }, []>("SELECT salt FROM auth_credentials ORDER BY id DESC LIMIT 1")
				.get();
			expect(after?.salt).toEqual(expect.any(String));
		} finally {
			loadCipher.mockRestore();
		}
	},
);

test("refresh keeps a shared OAuth login sealed when default added it after the named profile opened", async () => {
	await using dir = await TempDir.create("pi-profile-preserve-after-open-");
	const dbPath = dir.join("default.db");
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(8));
	const login = {
		type: "oauth",
		access: "expired-access",
		refresh: "synthetic-refresh",
		expires: 0,
		email: "shared@example.com",
	} as const;
	const refreshed = { ...login, access: "fresh-access", expires: Date.now() + 3_600_000 };

	const loadCipher = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
	try {
		const shared = await SqliteAuthCredentialStore.open(dbPath, { encrypt: false, preserveSealed: true });
		const local = new SqliteAuthCredentialStore(new Database(":memory:"));
		const auth = new AuthStorage(profileCredentialStore(local, shared), {
			...offlineOptions,
			refreshOAuthCredentialMints: true,
			refreshOAuthCredential: async () => refreshed,
		});
		try {
			await auth.credentials.reload();
			await seed(dbPath, "anthropic", login, cipher);
			expect(await auth.keys.get("anthropic", "session")).toBe(refreshed.access);

			using db = new Database(dbPath, { readonly: true });
			const row = db.query<vault.SealedCredential, []>("SELECT data, salt FROM auth_credentials").get();
			expect(row?.salt).toEqual(expect.any(String));
			expect(JSON.parse(cipher.open(row!))).toMatchObject({ access: refreshed.access, expires: refreshed.expires });
		} finally {
			auth.close();
		}
	} finally {
		loadCipher.mockRestore();
	}
});

test("a running named profile probes only the current shared logins for live usage", async () => {
	await using dir = await TempDir.create("pi-profile-live-usage-");
	const provider = "anthropic";
	const sharedPath = dir.join("default.db");
	const writer = new SqliteAuthCredentialStore(new Database(sharedPath));
	const seen: (string | undefined)[] = [];
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(params) {
			seen.push(params.credential.accessToken);
			return { provider, fetchedAt: Date.now(), limits: [] };
		},
	};
	const auth = new AuthStorage(
		profileCredentialStore(
			new SqliteAuthCredentialStore(new Database(":memory:")),
			new SqliteAuthCredentialStore(new Database(sharedPath)),
		),
		{ ...offlineOptions, usageProviderResolver: candidate => (candidate === provider ? usageProvider : undefined) },
	);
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

test("manual usage refresh keeps the last report during a named profile's endpoint hold", async () => {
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
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const shared = new SqliteAuthCredentialStore(new Database(":memory:"));
	const auth = new AuthStorage(profileCredentialStore(local, shared), {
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
