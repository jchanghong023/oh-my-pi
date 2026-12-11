import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";
import { peekStencilAuth } from "../../src/stencil/credential";

const CLOUD_ISSUER = "https://auth.stencil.so";

/** A structurally valid, unsigned JWT so the preflight can read its `iss` claim. */
function jwt(iss: string): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode({ iss })}.signature`;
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
		const privateToken = jwt("https://auth.example.com");
		const cloudToken = jwt(CLOUD_ISSUER);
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
		const storage = await storageWith([jwt("https://auth.example.com")]);
		try {
			expect(peekStencilAuth(storage, {}, "spotlight-cloud")).toEqual({ status: "missing" });
		} finally {
			storage.close();
		}
	});
});
