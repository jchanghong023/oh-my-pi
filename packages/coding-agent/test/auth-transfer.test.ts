import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { TempDir } from "@oh-my-pi/pi-utils";

const apiKey: AuthCredential = { type: "api_key", key: "test-laptop-key" };
const login: OAuthCredential = {
	type: "oauth",
	access: "test-access",
	refresh: "test-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	accountId: "acct-1",
};
const other = { ...login, email: "other@example.com", accountId: "acct-2" };

it.each([[false], [true]])(
	"round-trips refreshable credentials and replaces matching accounts (seeded: %s)",
	async seeded => {
		using dir = TempDir.createSync("omp-auth-transfer-");
		const laptop = await SqliteAuthCredentialStore.open(dir.join("laptop.db"));
		const cloud = await SqliteAuthCredentialStore.open(dir.join("cloud.db"));
		try {
			await laptop.upsertAuthCredential("openai", apiKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(2);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("openai")).toEqual([apiKey]);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("replaces an existing OAuth account and its legacy match on import", async () => {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	const provider = "openai-codex";
	try {
		const legacy = { ...login, email: undefined, access: "legacy-access" };
		await store.upsertAuthCredential(provider, legacy);
		const active = await store.upsertAuthCredential(provider, login);
		expect(active.map(row => row.credential)).toEqual([legacy, login]);
		const imported = { ...login, access: "imported-access", refresh: "imported-refresh" };
		await importAuthCredentials(store, { version: 1, credentials: [{ provider, credential: imported }] });

		expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([imported]);
	} finally {
		store.close();
	}
});

it("clears re-login warnings only for accounts restored by the import", async () => {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	const provider = "anthropic";
	try {
		for (const credential of [{ ...login, accountId: undefined }, other]) {
			const [row] = await store.upsertAuthCredential(provider, credential);
			await store.deleteAuthCredential(row!.id, "oauth refresh failed: invalid_grant");
		}
		const claims = Buffer.from(JSON.stringify({ email: login.email })).toString("base64url");
		const imported = { ...login, email: undefined, accountId: undefined, access: `synthetic.${claims}.token` };
		await importAuthCredentials(store, { version: 1, credentials: [{ provider, credential: imported }] });

		expect((await store.listDisabledCredentials(provider)).map(row => row.email)).toEqual([other.email]);
	} finally {
		store.close();
	}
});

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});
