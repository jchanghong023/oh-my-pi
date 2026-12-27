import { expect, test } from "bun:test";
import { discoverAuthStorage, openLocalAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import type { ApiKeyCredential, AuthStorage, AuthStorageOptions, OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { __saveDirsForTests, setProfile, TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const go = "opencode-go";
const hour = 3_600_000;
const key = (value: string): ApiKeyCredential => ({ type: "api_key", key: value, source: "login" });
const oauth = (account: string, access = account, expires = Date.now() + hour): OAuthCredential => ({
	type: "oauth",
	access,
	refresh: `refresh-${account}`,
	expires,
	email: `${account}@example.com`,
});

async function profiles(
	run: (open: (name: string, options?: AuthStorageOptions) => Promise<AuthStorage>) => Promise<void>,
) {
	await using root = await TempDir.create("pi-ai-profile-share-");
	const restore = __saveDirsForTests();
	const opened: AuthStorage[] = [];
	try {
		await withEnv(
			{
				OMP_CONFIG_ROOT: root.path(),
				PI_CODING_AGENT_DIR: undefined,
				OMP_AUTH_BROKER_URL: undefined,
				OMP_AUTH_ENCRYPT: "0",
				OMP_OFFLINE: undefined,
				OPENCODE_API_KEY: undefined,
				ANTHROPIC_API_KEY: undefined,
				ANTHROPIC_OAUTH_TOKEN: undefined,
			},
			async () => {
				setProfile(undefined);
				delete process.env.PI_CODING_AGENT_DIR;
				setProfile("work");
				await run(async (name, options) => {
					setProfile(name);
					const auth = await discoverAuthStorage({
						authStorageOptions: {
							usageProviderResolver: () => undefined,
							rankingStrategyResolver: () => undefined,
							...options,
						},
					});
					opened.push(auth);
					return auth;
				});
			},
		);
	} finally {
		for (const auth of opened) auth.close();
		restore();
	}
}

test("existing default logins work without signing in again or running default", () =>
	profiles(async open => {
		setProfile(undefined);
		const existing = await openLocalAuthCredentialStore();
		try {
			await existing.upsertAuthCredential(go, key("saved"));
			await existing.upsertAuthCredential("anthropic", oauth("saved-oauth"));
		} finally {
			existing.close();
		}
		for (const name of ["work", "home", "default"]) {
			const auth = await open(name);
			expect(await auth.keys.get(go, name)).toBe("saved");
			expect(await auth.keys.get("anthropic", name)).toBe("saved-oauth");
		}
	}));

test("named profiles share model logins, not old local keys, colliding limits or MCP grants", () =>
	profiles(async open => {
		const old = await openLocalAuthCredentialStore();
		try {
			const [row] = await old.upsertAuthCredential(go, key("legacy"));
			old.upsertCredentialBlock({
				credentialId: row!.id,
				providerKey: `${go}:api_key`,
				blockScope: "",
				blockedUntilMs: Date.now() + hour,
			});
			const work = await open("work");
			await work.credentials.upsert(go, key("A"));
			const [shared] = work.credentials.list(go);
			expect(shared!.id).toBe(row!.id);
			expect(await work.keys.get(go, "session")).toBe("A");
			await work.credentials.upsert(go, key("B"));
			await work.credentials.upsert("anthropic", oauth("team"));
			const mcp = "mcp_oauth:profile:work:https://example.com/mcp";
			await work.credentials.set(mcp, oauth("work"));
			const home = await open("home");
			expect(home.credentials.list(go).map(r => r.credential)).toEqual([key("A"), key("B")]);
			expect(await home.keys.get("anthropic", "session")).toBe("team");
			expect(home.credentials.list(mcp)).toEqual([]);
			expect(old.listAuthCredentials(mcp)[0]?.credential).toMatchObject({ access: "work" });
			const base = await open("default");
			expect(base.credentials.list(mcp)).toEqual([]);
			await home.credentials.removeById(go, shared!.id);
			for (const auth of [work, home, base]) expect(await auth.keys.get(go, "session")).toBe("B");
			await home.credentials.remove(go);
			expect(await work.keys.get(go, "session")).toBeUndefined();
			expect(old.listAuthCredentials(go).map(r => r.credential)).toEqual([key("legacy")]);
		} finally {
			old.close();
		}
	}));

test("limit snapshots identify the blocked shared login only in the profile that reached its limit", () =>
	profiles(async open => {
		const work = await open("work");
		await work.credentials.set(go, [key("A"), key("B")]);
		const home = await open("home");
		const ids = work.credentials.list(go).map(row => row.id);
		const block = {
			credentialId: ids[1]!,
			providerKey: `${go}:api_key`,
			blockScope: "",
			blockedUntilMs: Date.now() + hour,
		};
		work.blocks.upsert(block);
		expect(work.blocks.list(ids)).toEqual([expect.objectContaining(block)]);
		expect(home.blocks.list(ids)).toEqual([]);
	}));

test("rotating a limited key does not change another profile's session, limits or usage cache", () =>
	profiles(async open => {
		const work = await open("work");
		await work.credentials.set(go, [key("A"), key("B")]);
		await work.credentials.set("anthropic", [oauth("one"), oauth("two")]);
		const home = await open("home");
		const [one, two] = work.credentials.list("anthropic");
		work.sessions.pin("anthropic", "same", one!.id);
		home.sessions.pin("anthropic", "same", two!.id);
		expect(await work.keys.get("anthropic", "same")).toBe("one");
		expect(await home.keys.get("anthropic", "same")).toBe("two");
		const first = await work.keys.get(go, "same");
		expect(await home.keys.get(go, "same")).toBe(first);
		await work.limits.markReached(go, "same", { apiKey: first, retryAfterMs: hour });
		expect(await work.keys.get(go, "same")).toBe(first === "A" ? "B" : "A");
		expect(await home.keys.get(go, "same")).toBe(first);
		await work.credentials.set("deepseek", key("ds"));
		await home.credentials.poll();
		for (const [auth, usedFraction] of [
			[work, 0.9],
			[home, 0.05],
		] as const) {
			auth.usage.setProvider("deepseek", {
				id: "deepseek",
				supports: params => params.provider === "deepseek",
				fetchUsage: async () => ({
					provider: "deepseek",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "monthly",
							label: "Monthly",
							scope: { provider: "deepseek", shared: true },
							amount: { unit: "percent", usedFraction },
						},
					],
				}),
			});
			const reports = await auth.usage.reports({ provider: "deepseek" });
			expect(reports?.[0]?.limits[0]?.amount.usedFraction).toBe(usedFraction);
		}
		expect(work.usage.history({ provider: "deepseek" }).map(entry => entry.usedFraction)).toEqual([0.9]);
		expect(home.usage.history({ provider: "deepseek" }).map(entry => entry.usedFraction)).toEqual([0.05]);
	}));

test("a late OAuth refresh cannot undo another profile's logout or hide its next update", () =>
	profiles(async open => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<OAuthCredentials>();
		const work = await open("work", {
			refreshOAuthCredentialMints: true,
			refreshOAuthCredential: async () => {
				started.resolve();
				return gate.promise;
			},
		});
		const home = await open("home");
		await work.credentials.set("anthropic", [oauth("a", "expired", 0), oauth("b")]);
		await home.credentials.poll();
		const [a] = home.credentials.list("anthropic");
		const refreshing = work.oauth.refresh(a!.id).catch(() => undefined);
		await started.promise;
		expect(await home.credentials.removeById("anthropic", a!.id)).toBe(true);
		gate.resolve(oauth("a", "late"));
		await refreshing;
		expect(await work.keys.get("anthropic", "session")).toBe("b");
		await work.credentials.upsert("anthropic", oauth("b", "updated"));
		expect(await home.keys.get("anthropic", "session")).toBe("updated");
		expect(home.credentials.list("anthropic").map(row => row.id)).not.toContain(a!.id);
	}));
