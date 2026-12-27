import { expect, it, spyOn } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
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
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(3);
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
		process.exitCode = exitCode;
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
