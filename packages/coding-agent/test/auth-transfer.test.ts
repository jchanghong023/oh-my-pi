import { Database } from "bun:sqlite";
import { expect, it, spyOn } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { profileCredentialStore } from "@oh-my-pi/pi-ai/auth/profile-store";
import Auth, {
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { __saveDirsForTests, setProfile, TempDir } from "@oh-my-pi/pi-utils";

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
			const otherKey: AuthCredential = { type: "api_key", key: "test-laptop-other-key" };
			const cloudKey: AuthCredential = { type: "api_key", key: "test-cloud-key" };
			await laptop.upsertAuthCredential("opencode-go", apiKey);
			await laptop.upsertAuthCredential("opencode-go", otherKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("opencode-go", apiKey);
				await cloud.upsertAuthCredential("opencode-go", cloudKey);
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect(importAuthCredentials(cloud, doc).imported).toBe(3);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("opencode-go")).toEqual(
				expect.arrayContaining(seeded ? [cloudKey, apiKey, otherKey] : [apiKey, otherKey]),
			);
			expect(stored("opencode-go")).toHaveLength(seeded ? 3 : 2);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("keeps inaccessible shared logins and the default profile's private key when importing from a named profile", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-shared-");
	const sharedPath = dir.join("default.db");
	const namedPath = dir.join("work.db");
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(9));
	const defaultStore = new SqliteAuthCredentialStore(new Database(sharedPath), { cipher, encrypt: true });
	const namedWriter = new SqliteAuthCredentialStore(new Database(namedPath), { cipher, encrypt: true });
	const namedStore = profileCredentialStore(
		new SqliteAuthCredentialStore(new Database(namedPath)),
		new SqliteAuthCredentialStore(new Database(sharedPath)),
	);
	const privateKey = { ...apiKey, key: "default-exa-key" };
	try {
		await defaultStore.upsertAuthCredential("anthropic", other);
		await defaultStore.upsertAuthCredential("exa", privateKey);
		await namedWriter.upsertAuthCredential("exa", { ...apiKey, key: "old-exa-key" });
		importAuthCredentials(namedStore, {
			version: 1,
			credentials: [
				{ provider: "anthropic", credential: login },
				{ provider: "exa", credential: apiKey },
			],
		});

		expect(defaultStore.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([other, login]);
		expect(defaultStore.listAuthCredentials("exa").map(row => row.credential)).toEqual([privateKey]);
		expect(namedWriter.listAuthCredentials("exa").map(row => row.credential)).toEqual([apiKey]);
	} finally {
		namedStore.close();
		namedWriter.close();
		defaultStore.close();
	}
});

it("preserves the exact imported OAuth account's row ID over a legacy match", async () => {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	const provider = "openai-codex";
	try {
		const legacy = { ...login, email: undefined, access: "legacy-access" };
		await store.upsertAuthCredential(provider, legacy);
		const active = await store.upsertAuthCredential(provider, login);
		expect(active.map(row => row.credential)).toEqual([legacy, login]);
		const exactId = active[1]!.id;
		const imported = { ...login, access: "imported-access", refresh: "imported-refresh" };
		importAuthCredentials(store, { version: 1, credentials: [{ provider, credential: imported }] });

		expect(store.listAuthCredentials(provider)).toEqual([
			{ id: exactId, provider, credential: imported, disabledCause: null },
		]);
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
		importAuthCredentials(store, { version: 1, credentials: [{ provider, credential: imported }] });

		expect((await store.listDisabledCredentials(provider)).map(row => row.email)).toEqual([other.email]);
	} finally {
		store.close();
	}
});

it("refuses a different machine master key from a named profile without replacing the vault key", async () => {
	using dir = TempDir.createSync("omp-auth-rekey-");
	const restore = __saveDirsForTests();
	const root = process.env.OMP_CONFIG_ROOT;
	const exitCode = process.exitCode;
	const oldKey = Buffer.alloc(32, 1).toString("base64");
	const newKey = Buffer.alloc(32, 2).toString("base64");
	const readKey = spyOn(vault, "readCredentialMasterKey").mockResolvedValue(oldKey);
	const writeKey = spyOn(vault, "storeCredentialMasterKey").mockImplementation(async () => {
		throw new Error("must not reach the OS vault");
	});
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		process.env.OMP_CONFIG_ROOT = dir.path();
		setProfile("work");
		await new Auth(["key", newKey], { bin: "omp", version: "test", commands: new Map() }).run();
		expect(process.exitCode).toBe(1);
		expect(stderr.mock.calls[0]?.[0]).toContain(
			"cannot re-encrypt both this profile's database and the shared model logins",
		);
		expect(writeKey).not.toHaveBeenCalled();
	} finally {
		stderr.mockRestore();
		writeKey.mockRestore();
		readKey.mockRestore();
		restore();
		// Bun ignores assigning `undefined` to process.exitCode (it keeps the old value),
		// so a clean test process must restore an explicit 0.
		process.exitCode = exitCode ?? 0;
		if (root === undefined) delete process.env.OMP_CONFIG_ROOT;
		else process.env.OMP_CONFIG_ROOT = root;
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
