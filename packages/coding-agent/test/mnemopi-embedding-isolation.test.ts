import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as companyProvider from "@oh-my-pi/pi-coding-agent/config/company-provider";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, resolveMnemopiEmbeddingOptions } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { available, embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rpcSync } from "../src/thread/rpc";

const ENV_KEYS = [
	"NODE_ENV",
	"MNEMOPI_NO_EMBEDDINGS",
	"MNEMOPI_EMBEDDING_MODEL",
	"MNEMOPI_EMBEDDING_API_URL",
	"MNEMOPI_EMBEDDING_API_KEY",
	"MNEMOPI_EMBEDDINGS_VIA_API",
	"MNEMOPI_EMBEDDING_INPUT_TYPE",
	"MNEMOPI_EMBEDDING_QUERY_PREFIX",
	"OPENROUTER_BASE_URL",
	"OPENROUTER_API_KEY",
	"OPENAI_API_KEY",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const cleanEmbeddingEnv = {
	MNEMOPI_NO_EMBEDDINGS: undefined,
	MNEMOPI_EMBEDDING_MODEL: undefined,
	MNEMOPI_EMBEDDING_API_URL: undefined,
	MNEMOPI_EMBEDDING_API_KEY: undefined,
	MNEMOPI_EMBEDDINGS_VIA_API: undefined,
	MNEMOPI_EMBEDDING_INPUT_TYPE: undefined,
	MNEMOPI_EMBEDDING_QUERY_PREFIX: undefined,
};

function snapshotEnv(): Partial<Record<EnvKey, string>> {
	const snapshot: Partial<Record<EnvKey, string>> = {};
	for (const key of ENV_KEYS) {
		const value = Bun.env[key];
		if (value !== undefined) snapshot[key] = value;
	}
	return snapshot;
}

function restoreEnv(snapshot: Partial<Record<EnvKey, string>>): void {
	for (const key of ENV_KEYS) {
		const value = snapshot[key];
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
}

async function withEnv<T>(updates: Partial<Record<EnvKey, string | undefined>>, fn: () => Promise<T> | T): Promise<T> {
	const snapshot = snapshotEnv();
	try {
		for (const key of ENV_KEYS) {
			if (!(key in updates)) continue;
			const value = updates[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		resetEmbeddingProviderForTests();
		return await fn();
	} finally {
		restoreEnv(snapshot);
		resetEmbeddingProviderForTests();
	}
}

function settingsFor(overrides: Record<string, unknown>): Settings {
	return Settings.isolated({ "mnemopi.scoping": "global", ...overrides });
}

afterEach(() => {
	resetEmbeddingProviderForTests();
});

describe("mnemopi embedding isolation", () => {
	it("restricts company vectors to the configured gateway and revokes an existing route when disabled", async () => {
		const embeddings = { baseUrl: "https://vectors.test/v1", apiKey: "vector-key" };
		using _lane = vi.spyOn(companyProvider, "isCompanyLaneActive").mockReturnValue(true);
		using _snapshot = vi.spyOn(companyProvider, "getCompanyConfig").mockReturnValue({
			baseUrl: "https://chat.test",
			token: "chat-key",
			embeddings,
		});
		await withEnv(cleanEmbeddingEnv, () => {
			const settings = settingsFor({ "memory.backend": "mnemopi" });
			const policy = resolveMnemopiEmbeddingOptions(settings).embeddings;
			if (!policy) throw new Error("Expected a company embedding route");
			expect(policy.allowRemote?.(embeddings.baseUrl)).toBe(true);
			expect(policy.allowRemote?.(`${embeddings.baseUrl}/other`)).toBe(false);
			expect(policy.requestRedirect?.()).toBe("error");
			cfgDisabledProviders.set(settings, ["company"]);
			expect(policy.allowRemote?.(embeddings.baseUrl)).toBe(false);
			expect(resolveMnemopiEmbeddingOptions(settings).embeddingApiKey).toBeUndefined();
		});
	});

	it("fork regression: uses independent company vector credentials, caps overload retries, and honors explicit routes", async () => {
		const lane = vi.spyOn(companyProvider, "isCompanyLaneActive").mockReturnValue(true);
		const chat = { baseUrl: "http://company-chat.test", token: "chat-key" };
		const snapshot = vi.spyOn(companyProvider, "getCompanyConfig").mockReturnValue(chat);
		const settings = settingsFor({ "memory.backend": "mnemopi", "mnemopi.embeddingModel": "" });
		try {
			await withEnv(
				{
					...cleanEmbeddingEnv,
					OPENAI_API_KEY: "generic-chat-key",
				},
				async () => {
					expect(resolveMnemopiEmbeddingOptions(settings)).toMatchObject({
						embeddingModel: "intfloat/multilingual-e5-large",
						embeddingApiUrl: undefined,
						embeddingApiKey: undefined,
					});
					snapshot.mockReturnValue({
						...chat,
						embeddings: { baseUrl: "https://company-vector.test/v1", apiKey: "company-vector-key" },
					});
					const requests: Request[] = [];
					const serve = async (input: string | URL | Request, init?: RequestInit) => {
						requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
						return new Response("temporarily overloaded", { status: 503, headers: { "retry-after": "0" } });
					};
					const transport = vi
						.spyOn(globalThis, "fetch")
						.mockImplementation(Object.assign(serve, { preconnect: () => {} }));
					const db = new Database(":memory:");
					const config = loadMnemopiConfig(settings, settings.getCwd());
					const memory = new Mnemopi({ db, ...config.providerOptions });
					try {
						expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["hello"]))).toBeNull();
						expect(requests.map(request => [request.url, request.headers.get("authorization")])).toEqual(
							Array.from({ length: 4 }, () => [
								"https://company-vector.test/v1/embeddings",
								"Bearer company-vector-key",
							]),
						);
						expect(await requests[0]?.json()).toMatchObject({ model: "Qwen3-Embedding-8B" });
					} finally {
						memory.close();
						db.close();
						transport.mockRestore();
					}
					await withEnv({ MNEMOPI_EMBEDDING_MODEL: "BAAI/bge-base-en-v1.5" }, () => {
						expect(resolveMnemopiEmbeddingOptions(settings)).toMatchObject({
							embeddingModel: "BAAI/bge-base-en-v1.5",
							embeddingApiUrl: undefined,
							embeddingApiKey: undefined,
						});
					});
					const customUrl = "https://custom-vector.test/v1";
					const custom = settingsFor({ "memory.backend": "mnemopi", "mnemopi.embeddingApiUrl": customUrl });
					expect(resolveMnemopiEmbeddingOptions(custom)).toMatchObject({
						embeddingApiUrl: customUrl,
						embeddingApiKey: undefined,
					});
					await withEnv({ MNEMOPI_EMBEDDING_API_URL: "https://custom-vector.test/openrouter.ai/v1" }, () => {
						expect(resolveMnemopiEmbeddingOptions(settings)).toMatchObject({
							embeddingApiUrl: "https://custom-vector.test/openrouter.ai/v1",
							embeddingApiKey: undefined,
						});
					});
				},
			);
		} finally {
			snapshot.mockRestore();
			lane.mockRestore();
		}
	});

	it.each([1, 64])(
		"fork regression: one overloaded query embedding serves both recall banks (batch size %i)",
		async batchSize => {
			const dir = TempDir.createSync("mnemopi-recall-retry-");
			const lane = vi.spyOn(companyProvider, "isCompanyLaneActive").mockReturnValue(true);
			const chat = { baseUrl: "http://company-chat.test", token: "chat-key" };
			const snapshot = vi.spyOn(companyProvider, "getCompanyConfig").mockReturnValue(chat);
			const settings = settingsFor({
				"memory.backend": "mnemopi",
				"mnemopi.scoping": "per-project-tagged",
				"mnemopi.bank": "project-alpha",
				"mnemopi.dbPath": dir.join("mnemopi.db"),
				"mnemopi.llmMode": "none",
				"mnemopi.autoRecall": false,
				"mnemopi.recallRelevance": "off",
			});
			const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
			let state: MnemopiSessionState | undefined;
			const requests: string[] = [];
			const inputs: number[] = [];
			let served = 0;
			const server = Bun.serve({
				port: 0,
				async fetch(request) {
					requests.push(request.url);
					const body = (await request.json()) as { input?: string[] };
					const input = body.input ?? [];
					inputs.push(input.length);
					served += 1;
					// With a batch size of one the first part succeeds before the overload hits
					// the second part; its retries must share the operation's remaining budget.
					if (batchSize === 1 && served === 1) {
						return Response.json({ data: input.map(() => ({ embedding: [0, 1, 0] })) });
					}
					return new Response("temporarily overloaded", { status: 503, headers: { "retry-after": "0" } });
				},
			});
			const vectorBase = `http://127.0.0.1:${server.port}/v1`;
			try {
				await Promise.all([loadMnemopi(), loadMnemopiCore()]);
				await withEnv(cleanEmbeddingEnv, async () => {
					snapshot.mockReturnValue({
						...chat,
						embeddings: { baseUrl: vectorBase, apiKey: "company-vector-key" },
					});
					const config = loadMnemopiConfig(settings, dir.path());
					expect(config.providerOptions.embeddingApiUrl).toBe(vectorBase);
					// The store worker asks these policy checks synchronously; production marks
					// them `rpcSync` when it resolves the provider options.
					const policy = config.providerOptions.embeddings;
					if (policy !== undefined && policy !== false) {
						policy.batchSize = batchSize;
						if (policy.allowRemote) policy.allowRemote = rpcSync(policy.allowRemote);
						if (policy.requestRedirect) policy.requestRedirect = rpcSync(policy.requestRedirect);
					}
					const opened = new MnemopiSessionState({
						sessionId: sessionManager.getSessionId(),
						config,
						session: {
							sessionId: sessionManager.getSessionId(),
							settings,
							sessionManager,
							modelRegistry: {
								getApiKeyForProvider: async () => undefined,
								resolver: () => async () => undefined,
							},
							emitNotice: () => {},
							getHindsightSessionState: () => undefined,
							subscribe: () => () => {},
						} as never,
					});
					state = opened;
					// A manual recall reads the project and shared banks under
					// `per-project-tagged`, and the shared bank also gets a broadened
					// fallback query.
					await opened.recallResultsScoped("project alpha espresso launch checklist");
				});
				// One recall spends at most four attempts: a single request for both texts
				// (batch size 64), or one successful part plus the remaining budget for the
				// second part (batch size 1) — never two full retry chains.
				expect(requests).toHaveLength(4);
				expect(inputs.every(count => count === (batchSize === 1 ? 1 : 2))).toBe(true);
				expect(requests.every(url => url === `${vectorBase}/embeddings`)).toBe(true);
			} finally {
				await state?.dispose({ consolidate: false });
				server.stop(true);
				await dir.remove();
				snapshot.mockRestore();
				lane.mockRestore();
			}
		},
	);

	it("keeps local defaults and non-rerouted API models off the chat base URL", async () => {
		let chatRequests = 0;
		const chat = Bun.serve({
			port: 0,
			fetch: () => {
				chatRequests += 1;
				return Response.json({ data: [] });
			},
		});

		try {
			await withEnv(
				{
					NODE_ENV: "test",
					...cleanEmbeddingEnv,
					OPENROUTER_BASE_URL: chat.url.toString().replace(/\/+$/, ""),
					OPENROUTER_API_KEY: "sk-or-chat",
					OPENAI_API_KEY: "sk-openai-chat",
				},
				async () => {
					for (const overrides of [{}, { "mnemopi.embeddingModel": "openai/text-embedding-3-small" }]) {
						const config = loadMnemopiConfig(settingsFor(overrides), "/tmp/mnemopi-embedding-isolation");
						expect(config.providerOptions.embeddingApiUrl).toBeUndefined();
						expect(config.providerOptions.embeddingApiKey).toBeUndefined();

						const db = new Database(":memory:");
						const memory = new Mnemopi({ db, ...config.providerOptions });
						try {
							// Without an explicit endpoint or key the API model targets the
							// official host, and the local default stays local; neither may
							// turn into a request to the chat gateway.
							expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => available())).toBe(false);
							expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["hello"]))).toBeNull();
						} finally {
							memory.close();
							db.close();
						}
					}
				},
			);
			expect(chatRequests).toBe(0);
		} finally {
			chat.stop(true);
		}
	});
});
