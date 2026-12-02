import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as companyProvider from "@oh-my-pi/pi-coding-agent/config/company-provider";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, resolveMnemopiEmbeddingOptions } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { available, embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";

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
	it("uses only independent company vector defaults and gives explicit routes precedence", async () => {
		const lane = vi.spyOn(companyProvider, "isCompanyLaneActive").mockReturnValue(true);
		const chat = { baseUrl: "http://company-chat.test", token: "chat-key" };
		const snapshot = vi.spyOn(companyProvider, "getCompanyConfig").mockReturnValue(chat);
		const settings = settingsFor({ "memory.backend": "mnemopi" });
		try {
			await withEnv(
				{
					MNEMOPI_NO_EMBEDDINGS: undefined,
					MNEMOPI_EMBEDDING_MODEL: undefined,
					MNEMOPI_EMBEDDING_API_URL: undefined,
					MNEMOPI_EMBEDDING_API_KEY: undefined,
					MNEMOPI_EMBEDDINGS_VIA_API: undefined,
					MNEMOPI_EMBEDDING_INPUT_TYPE: undefined,
					MNEMOPI_EMBEDDING_QUERY_PREFIX: undefined,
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
					const company = resolveMnemopiEmbeddingOptions(settings);
					expect(company).toMatchObject({
						embeddingModel: "Qwen3-Embedding-8B",
						embeddingApiUrl: "https://company-vector.test/v1",
					});
					const key = company.embeddingApiKey;
					const resolvedKey = typeof key === "function" ? await key({ error: undefined, lastChance: false }) : key;
					expect(resolvedKey).toBe("company-vector-key");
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
					MNEMOPI_NO_EMBEDDINGS: undefined,
					MNEMOPI_EMBEDDING_MODEL: undefined,
					MNEMOPI_EMBEDDING_API_URL: undefined,
					MNEMOPI_EMBEDDING_API_KEY: undefined,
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
