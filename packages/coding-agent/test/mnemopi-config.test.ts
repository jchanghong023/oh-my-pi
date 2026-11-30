import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";

function config(overrides: Record<string, unknown>, agentDir = "/tmp/mnemopi-config-test"): MnemopiBackendConfig {
	return loadMnemopiConfig(Settings.isolated({ "mnemopi.scoping": "global", ...overrides }), agentDir);
}

function withEnv<T>(key: string, value: string | undefined, run: () => T): T {
	const previous = Bun.env[key];
	if (value === undefined) delete Bun.env[key];
	else Bun.env[key] = value;
	try {
		return run();
	} finally {
		if (previous === undefined) delete Bun.env[key];
		else Bun.env[key] = previous;
	}
}

const configured = "openai/text-embedding-3-small";
const environment = "BAAI/bge-large-en-v1.5";
it.each([
	["en", undefined, undefined, "BAAI/bge-base-en-v1.5"],
	["multilingual", undefined, undefined, "intfloat/multilingual-e5-large"],
	["en", "  ", undefined, "BAAI/bge-base-en-v1.5"],
	["en", undefined, environment, environment],
	["en", "  ", environment, environment],
	["en", null, environment, environment],
	["multilingual", configured, environment, configured],
] as const)("resolves embedding variant %s with model %s and env %s", (variant, model, env, expected) => {
	const overrides = {
		"mnemopi.embeddingVariant": variant,
		...(model === undefined ? {} : { "mnemopi.embeddingModel": model }),
	};
	const actual = withEnv("MNEMOPI_EMBEDDING_MODEL", env, () => config(overrides).providerOptions.embeddingModel);
	expect(actual).toBe(expected);
});

it("falls back to the input-type env flag unless an explicit false suppresses it", () => {
	withEnv("MNEMOPI_EMBEDDING_INPUT_TYPE", "1", () => {
		expect(config({}).providerOptions.embeddings).toMatchObject({ inputType: true });
		expect(config({ "mnemopi.embeddingInputType": false }).providerOptions.embeddings).toMatchObject({
			inputType: false,
		});
	});
});

// A chat base URL or generic API key is not an embedding configuration: only Mnemopi's own
// settings and environment variables may select an embedding route or credential.
describe("loadMnemopiConfig embedding endpoint credentials", () => {
	function withEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
		const previous = new Map<string, string | undefined>();
		for (const key of Object.keys(env)) previous.set(key, Bun.env[key]);
		try {
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
			return run();
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
		}
	}

	it("does not adopt OPENROUTER_BASE_URL as an embedding endpoint", () => {
		const embeddingApiUrl = withEnv(
			{ OPENROUTER_BASE_URL: "https://chat-gateway.example/v1", MNEMOPI_EMBEDDING_API_URL: undefined },
			() => config({}).providerOptions.embeddingApiUrl,
		);
		expect(embeddingApiUrl).toBeUndefined();
	});

	it("ignores generic chat keys for an explicit custom embedding URL", () => {
		const options = withEnv(
			{
				OPENROUTER_API_KEY: "sk-or-chat",
				OPENAI_API_KEY: "sk-openai-chat",
				MNEMOPI_EMBEDDING_API_KEY: undefined,
			},
			() => config({ "mnemopi.embeddingApiUrl": "https://embeddings.example/v1" }).providerOptions,
		);
		expect(options.embeddingApiUrl).toBe("https://embeddings.example/v1");
		expect(options.embeddingApiKey).toBeUndefined();
	});

	it("uses MNEMOPI_EMBEDDING_API_KEY for an explicit custom embedding URL", () => {
		const embeddingApiKey = withEnv(
			{ MNEMOPI_EMBEDDING_API_KEY: "sk-mnemopi-embedding", OPENROUTER_API_KEY: "sk-or-chat" },
			() => config({ "mnemopi.embeddingApiUrl": "https://embeddings.example/v1" }).providerOptions.embeddingApiKey,
		);
		expect(embeddingApiKey).toBe("sk-mnemopi-embedding");
	});

	it("leaves the official OpenRouter endpoint to the managed resolver", () => {
		const embeddingApiKey = withEnv(
			{ OPENROUTER_API_KEY: "sk-or-chat", MNEMOPI_EMBEDDING_API_KEY: undefined },
			() => config({ "mnemopi.embeddingApiUrl": "https://openrouter.ai/api/v1" }).providerOptions.embeddingApiKey,
		);
		expect(embeddingApiKey).toBeUndefined();
	});

	it("lets an explicit MNEMOPI_EMBEDDING_API_KEY win for the official or default host", () => {
		const keyFor = (overrides: Record<string, unknown>) =>
			withEnv(
				{ MNEMOPI_EMBEDDING_API_KEY: "sk-mnemopi-embedding", OPENROUTER_API_KEY: "sk-or-chat" },
				() => config(overrides).providerOptions.embeddingApiKey,
			);
		expect(keyFor({})).toBe("sk-mnemopi-embedding");
		expect(keyFor({ "mnemopi.embeddingApiUrl": "https://openrouter.ai/api/v1" })).toBe("sk-mnemopi-embedding");
	});
});

const agentDir = "/tmp/mnemopi-blank-db-path-test";
it.each([
	[" \t ", path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db")],
	["  ~/custom.db  ", path.join(os.homedir(), "custom.db")],
	// Separators are normalized to the host, but `..` must survive: after a symlinked directory
	// it names a different location than the lexically collapsed path.
	["/tmp/link/../db.sqlite3", "/tmp/link/../db.sqlite3".replaceAll("/", path.sep)],
] as const)("resolves dbPath %s", (dbPath, expected) => {
	expect(config({ "mnemopi.dbPath": dbPath }, agentDir).dbPath).toBe(expected);
});
