import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	AuthBrokerUnservedProviderError,
	HybridAuthCredentialStore,
	openAuthCredentialStore,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { __saveDirsForTests, getAgentDbPath, setProfile, TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const TOKEN = "test-bearer";
const UNSERVED = "test-unserved-oauth";
const SOURCE = "auth-broker-local-providers-test";
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };
const LOGIN = { access: "access-1", refresh: "refresh-1", email: "me@x.io" };
const loginCallbacks = { onAuth: () => {}, onPrompt: async () => "", onProgress: () => {} };

describe("logins an auth broker stores but does not serve", () => {
	let temp: TempDir;
	let brokerStorage: AuthStorage;
	let handle: AuthBrokerServerHandle;

	/** Make the broker persist `UNSERVED` rows but leave them out of every snapshot, as a broker that pauses it does. */
	const stopServing = () => {
		const pool = brokerStorage.credentials;
		const snapshot = pool.snapshot.bind(pool);
		return vi.spyOn(pool, "snapshot").mockImplementation(() => {
			const served = snapshot();
			return { ...served, credentials: served.credentials.filter(entry => entry.provider !== UNSERVED) };
		});
	};

	const brokerClientStore = async () => {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
		return new RemoteAuthCredentialStore({ client, initialSnapshot: snapshot.snapshot, streamSnapshots: false });
	};

	const openAgentDb = (options?: { encrypt: false }) => SqliteAuthCredentialStore.open(temp.join("agent.db"), options);

	/** A client process: broker store plus this machine's agent.db, as discovery opens it. */
	const openClient = async (local?: SqliteAuthCredentialStore) => {
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: local ?? (await openAgentDb()) }),
		);
		await storage.credentials.reload();
		return storage;
	};

	const readAgentDb = async (provider: string) => {
		const agentDb = await openAgentDb();
		try {
			return agentDb.listAuthCredentials(provider).map(row => row.credential);
		} finally {
			agentDb.close();
		}
	};

	const registerUnserved = (
		expiresIn: number,
		extra: { refreshToken?: (credentials: OAuthCredentials) => Promise<OAuthCredentials> } = {},
	) =>
		registerOAuthProvider({
			id: UNSERVED,
			name: "Unserved test login",
			sourceId: SOURCE,
			login: async () => ({ ...LOGIN, expires: Date.now() + expiresIn }),
			...extra,
		});

	beforeEach(async () => {
		temp = await TempDir.create("auth-broker-local-providers-");
		brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		handle = startAuthBroker({ storage: brokerStorage, ...BROKER_OPTIONS });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
		await handle.close();
		brokerStorage.close();
		await temp.remove();
	});

	test("a device-bound login's usage is probed on this machine, not left to the broker", async () => {
		const usageUrls: string[] = [];
		const usageFetch = Object.assign(
			async (input: string | URL | Request) => {
				usageUrls.push(String(input));
				return Response.json({ remainingPercentage: 0 });
			},
			{ preconnect: fetch.preconnect },
		);
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: await openAgentDb() }),
			{ usageFetch },
		);
		try {
			await storage.credentials.reload();
			const login = { type: "oauth" as const, ...LOGIN, accountId: "sub-1", expires: Date.now() + 3_600_000 };
			await storage.credentials.set("google-ai-ultra", [login]);

			const reports = await storage.usage.reports({ provider: "google-ai-ultra" });

			// The broker never sees this login; only a local probe can have produced the spent allowance.
			expect(usageUrls).toEqual(["https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota"]);
			expect(reports?.[0]?.limits.map(limit => limit.status)).toEqual(["exhausted"]);
		} finally {
			storage.close();
		}
	});

	test("a named profile keeps its device-bound login and private blocks when it enables a broker", async () => {
		const restoreDirs = __saveDirsForTests();
		try {
			await withEnv(
				{ OMP_CONFIG_ROOT: temp.path(), OMP_AUTH_ENCRYPT: "0", PI_CODING_AGENT_DIR: undefined },
				async () => {
					setProfile(undefined);
					delete process.env.PI_CODING_AGENT_DIR;
					setProfile("work");
					const provider = "google-ai-ultra";
					const login = { type: "oauth" as const, ...LOGIN, expires: Date.now() + 3_600_000 };
					const { store: withoutBroker } = await openAuthCredentialStore({ brokerConfig: null });
					try {
						await withoutBroker.upsertAuthCredential(provider, login);
					} finally {
						withoutBroker.close();
					}

					const fallback = await SqliteAuthCredentialStore.open(getAgentDbPath());
					try {
						fallback.markBrokerLocalProvider(UNSERVED);
						await fallback.upsertAuthCredential(UNSERVED, { type: "api_key", key: "named-fallback" });
					} finally {
						fallback.close();
					}

					const options = {
						brokerConfig: { url: handle.url, token: TOKEN },
						cachePath: temp.join("snapshot.json"),
					};
					const gatewayOptions = {
						...options,
						applyPoolToLocal: true,
						accountPool: new Map([
							["*", { accounts: new Set<string>(), apiKeys: false }],
							[UNSERVED, { apiKeys: true }],
						]),
					};
					const { store: gatewayStore } = await openAuthCredentialStore(gatewayOptions);
					const gateway = new AuthStorage(gatewayStore);
					try {
						await gateway.credentials.reload();
						expect(gateway.credentials.snapshot().credentials.map(row => row.provider)).not.toContain(provider);
						expect(gatewayStore.listAuthCredentials(provider)).toEqual([]);
						expect(await gateway.keys.get(UNSERVED)).toBe("named-fallback");
					} finally {
						gateway.close();
					}

					const { store: work } = await openAuthCredentialStore(options);
					try {
						if (!(work instanceof HybridAuthCredentialStore)) throw new Error("expected a broker-backed store");
						const [shared] = work.listAuthCredentials(provider);
						const [local] = work.listAuthCredentials(UNSERVED);
						expect(shared?.credential).toEqual(login);
						expect(local?.credential).toEqual({ type: "api_key", key: "named-fallback" });
						expect(shared!.id).not.toBe(local!.id);
						const providerKey = `${provider}:quota`;
						const until = Date.now() + 60_000;
						work.upsertCredentialBlock({
							credentialId: shared!.id,
							providerKey,
							blockScope: "",
							blockedUntilMs: until,
						});
						expect(work.getCredentialBlock(shared!.id, providerKey, "")).toBe(until);

						setProfile("home");
						const { store: home } = await openAuthCredentialStore(options);
						try {
							if (!(home instanceof HybridAuthCredentialStore))
								throw new Error("expected a broker-backed store");
							const [sameLogin] = home.listAuthCredentials(provider);
							expect(sameLogin?.credential).toEqual(login);
							expect(home.getCredentialBlock(sameLogin!.id, providerKey, "")).toBeUndefined();
							expect(home.listAuthCredentials(UNSERVED)).toEqual([]);
							await home.deleteAuthCredential(sameLogin!.id, "logged out");
							expect(work.pollExternalChanges()).toBe(true);
							expect(work.listAuthCredentials(provider)).toEqual([]);
							expect(work.listAuthCredentials(UNSERVED)).toEqual([local]);
						} finally {
							home.close();
						}
					} finally {
						work.close();
					}
				},
			);
		} finally {
			restoreDirs();
		}
	});

	test("saving CodeAgent stays in SQLite, and a broker over that database will not serve its key", async () => {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
		// Simulate a previously saved remote CodeAgent credential from an older broker.
		const initialSnapshot = {
			...snapshot.snapshot,
			credentials: [
				{
					id: 1,
					provider: "codeagent",
					credential: { type: "api_key" as const, key: "remote-test-id" },
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		const remote = new RemoteAuthCredentialStore({ client, initialSnapshot, streamSnapshots: false });
		const storage = new AuthStorage(new HybridAuthCredentialStore({ broker: remote, local: await openAgentDb() }));
		const login = { type: "api_key" as const, key: "local-test-id", source: "login" as const };
		try {
			await storage.credentials.reload();
			expect(storage.credentials.get("codeagent")).toBeUndefined();
			await storage.oauth.login("codeagent", { ...loginCallbacks, onPrompt: async () => login.key });
			expect(storage.credentials.get("codeagent")).toEqual(login);
			expect(await readAgentDb("codeagent")).toEqual([login]);
			expect(brokerStorage.credentials.get("codeagent")).toBeUndefined();
		} finally {
			storage.close();
		}

		// A broker can be served from the same default database that a client writes to.
		await brokerStorage.credentials.set("codeagent", [login]);
		const served = await client.fetchSnapshot();
		if (served.status !== 200) throw new Error("broker returned no snapshot");
		expect(served.snapshot.credentials.map(entry => entry.provider)).not.toContain("codeagent");
	});

	test("a broker cannot manage local-only rows in a database it shares with the client", async () => {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const login = { type: "api_key" as const, key: "local-test-id" };
		await brokerStorage.credentials.set("codeagent", [login]);
		const [local] = brokerStorage.credentials.list("codeagent");
		const id = local!.id;
		const scope = { providerKey: "codeagent:api_key", blockScope: "test" };
		await expect(
			client.upsertCredentialBlock(id, { ...scope, blockedUntilMs: Date.now() + 60_000 }),
		).rejects.toMatchObject({
			status: 404,
		});
		await expect(client.deleteCredentialBlock(id, scope)).rejects.toMatchObject({ status: 404 });
		await expect(client.deleteCredentialBlocks(id)).rejects.toMatchObject({ status: 404 });
		await expect(client.disableCredentialIfMatches(id, JSON.stringify(login), "disabled")).rejects.toMatchObject({
			status: 404,
		});
		await expect(client.disableCredential(id, "disabled")).rejects.toMatchObject({ status: 404 });
		expect(brokerStorage.credentials.get("codeagent")).toEqual(login);

		await brokerStorage.credentials.set("anthropic", [{ type: "api_key", key: "broker-test-key" }]);
		const [ordinary] = brokerStorage.credentials.list("anthropic");
		await expect(client.disableCredential(ordinary!.id, "disabled")).resolves.toEqual({ ok: true });
		expect(brokerStorage.credentials.get("anthropic")).toBeUndefined();
	});

	test("a broker-only client fails the upload instead of reporting a login that vanishes", async () => {
		stopServing();
		const remote = await brokerClientStore();
		try {
			await expect(
				remote.upsertAuthCredential(UNSERVED, { type: "oauth", ...LOGIN, expires: Date.now() + 3_600_000 }),
			).rejects.toBeInstanceOf(AuthBrokerUnservedProviderError);
			expect(remote.listAuthCredentials(UNSERVED)).toEqual([]);
		} finally {
			remote.close();
		}
	});

	test("the login is kept in agent.db, survives a restart, and refreshes locally", async () => {
		const refreshToken = vi.fn(async (credentials: OAuthCredentials) => ({
			...credentials,
			access: "access-2",
			refresh: "refresh-2",
			expires: Date.now() + 3_600_000,
		}));
		// Already expired, so the first request after the restart must refresh.
		registerUnserved(-1, { refreshToken });
		await brokerStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-broker" }]);
		stopServing();

		const first = await openClient();
		await first.oauth.login(UNSERVED, loginCallbacks);
		first.close();

		const restarted = await openClient();
		try {
			expect(await restarted.keys.get(UNSERVED)).toBe("access-2");
			expect(refreshToken.mock.calls.map(([credential]) => credential.refresh)).toEqual([LOGIN.refresh]);
			expect(await restarted.keys.get("anthropic")).toBe("sk-broker");
		} finally {
			restarted.close();
		}
		expect(await readAgentDb(UNSERVED)).toEqual([
			expect.objectContaining({ type: "oauth", access: "access-2", refresh: "refresh-2", email: "me@x.io" }),
		]);
	});

	test("parallel clients keep a local login when the first client spends its refresh token", async () => {
		const spent = Promise.withResolvers<void>();
		const finishExchange = Promise.withResolvers<void>();
		let exchanged = false;
		registerUnserved(-60_000, {
			async refreshToken(current) {
				if (exchanged) throw new Error("HTTP 400 invalid_grant");
				exchanged = true;
				spent.resolve();
				await finishExchange.promise;
				return { ...current, access: "access-2", refresh: "refresh-2", expires: Date.now() + 3_600_000 };
			},
		});
		stopServing();
		const leader = await openClient();
		await leader.oauth.login(UNSERVED, loginCallbacks);
		const peerDb = await openAgentDb();
		const peer = await openClient(peerDb);
		// Hold the rotated token until the second client is waiting on the same row.
		const contended = Promise.withResolvers<void>();
		const acquire = peerDb.tryAcquireCredentialRefreshLease.bind(peerDb);
		vi.spyOn(peerDb, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAtMs) => {
			const acquired = acquire(id, owner, expiresAtMs);
			if (!acquired) contended.resolve();
			return acquired;
		});
		try {
			const first = leader.keys.get(UNSERVED);
			await Promise.race([spent.promise, first]);
			const second = peer.keys.get(UNSERVED);
			try {
				await Promise.race([contended.promise, second]);
			} finally {
				finishExchange.resolve();
			}
			expect(await Promise.all([first, second])).toEqual(["access-2", "access-2"]);
			expect(await readAgentDb(UNSERVED)).toEqual([
				expect.objectContaining({ access: "access-2", refresh: "refresh-2" }),
			]);
		} finally {
			leader.close();
			peer.close();
		}
	});

	test("a full snapshot hides broker rows for empty local routes and adopts a peer's next route", async () => {
		await brokerStorage.credentials.upsert("fixture-empty", { type: "api_key", key: "remote" });
		const writer = await openAgentDb({ encrypt: false });
		const device = "fixture-device";
		writer.markBrokerLocalProvider("fixture-empty");
		writer.markBrokerLocalProvider(device);
		await writer.saveApiKey(device, "local-device");
		const store = new HybridAuthCredentialStore({
			broker: await brokerClientStore(),
			local: await openAgentDb({ encrypt: false }),
		});
		try {
			const initial = store.listAuthCredentials();
			expect(initial.map(row => row.provider)).toEqual([device]);
			expect(initial[0]!.id).toBeLessThan(0);
			expect(store.listAuthCredentials("fixture-empty")).toEqual([]);

			writer.markBrokerLocalProvider("fixture-peer");
			await writer.saveApiKey("fixture-peer", "local-peer");
			expect(store.pollExternalChanges()).toBe(true);
			expect(store.listAuthCredentials().map(row => row.provider)).toEqual([device, "fixture-peer"]);
			expect(store.pollExternalChanges()).toBe(false);
		} finally {
			store.close();
			writer.close();
		}
	});

	test("logging out of the last local login sends the next login and refresh back to the broker", async () => {
		registerUnserved(-60_000, {
			refreshToken: async current => ({ ...current, access: "broker-access", expires: Date.now() + 3_600_000 }),
		});
		const serving = stopServing();
		const client = await openClient();
		try {
			await client.oauth.login(UNSERVED, loginCallbacks);
			await client.credentials.remove(UNSERVED);

			// The broker serves the provider again (e.g. it was upgraded).
			serving.mockRestore();
			await client.oauth.login(UNSERVED, loginCallbacks);
			expect(await client.keys.get(UNSERVED)).toBe("broker-access");
			expect(brokerStorage.credentials.list(UNSERVED).map(row => row.credential)).toEqual([
				expect.objectContaining({ access: "broker-access" }),
			]);
		} finally {
			client.close();
		}
		// Served, yet not from agent.db: the broker holds it.
		expect(await readAgentDb(UNSERVED)).toEqual([]);
	});
});
