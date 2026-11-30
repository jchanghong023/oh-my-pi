import { expect, it } from "bun:test";
import { embeddingDimFor, isApiModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { env } from "./helpers/Umnemopi2";

it("resolves known embedding dimensions and lets an explicit dimension override both lookup and fallback", () => {
	using _defaults = env({ MNEMOPI_EMBEDDING_DIM: undefined });
	expect(embeddingDimFor("BAAI/bge-small-en-v1.5")).toBe(384);
	expect(embeddingDimFor("BAAI/bge-base-en-v1.5")).toBe(768);
	expect(embeddingDimFor("BAAI/bge-large-en-v1.5")).toBe(1024);
	expect(embeddingDimFor("BAAI/bge-small-zh-v1.5")).toBe(512);
	expect(embeddingDimFor("BAAI/bge-base-zh-v1.5")).toBe(768);
	expect(embeddingDimFor("BAAI/bge-large-zh-v1.5")).toBe(1024);
	expect(embeddingDimFor("intfloat/multilingual-e5-small")).toBe(384);
	expect(embeddingDimFor("intfloat/multilingual-e5-base")).toBe(768);
	expect(embeddingDimFor("intfloat/multilingual-e5-large")).toBe(1024);
	expect(embeddingDimFor("BAAI/bge-m3")).toBe(1024);
	expect(embeddingDimFor("jina-embeddings-v5-omni-nano")).toBe(768);
	expect(embeddingDimFor("jina-embeddings-v5-omni-small")).toBe(1024);
	expect(embeddingDimFor("openai/text-embedding-3-small")).toBe(1536);
	expect(embeddingDimFor("text-embedding-3-large")).toBe(3072);
	expect(embeddingDimFor("some/unknown-model")).toBe(384);

	using _override = env({ MNEMOPI_EMBEDDING_DIM: "768" });
	expect(embeddingDimFor("BAAI/bge-small-en-v1.5")).toBe(768);
	expect(embeddingDimFor("unknown-model")).toBe(768);
});

interface RoutingCase {
	readonly name: string;
	readonly embeddingUrl: string | undefined;
	readonly chatUrl: string | undefined;
	readonly expected: ReadonlyArray<readonly [string, boolean]>;
}

// A chat base URL is not embedding routing: only an explicit embedding URL selects
// API routing for a local model, while API-named models always route to the API.
const ROUTING_CASES: readonly RoutingCase[] = [
	{
		name: "unset endpoints",
		embeddingUrl: undefined,
		chatUrl: undefined,
		expected: [
			["openai/text-embedding-3-small", true],
			["text-embedding-3-large", true],
			["my-org/text-embedding-custom", true],
			["BAAI/bge-small-en-v1.5", false],
			["jina-embeddings-v5-omni-nano", false],
		],
	},
	{
		name: "chat base URL only",
		embeddingUrl: undefined,
		chatUrl: "https://chat-gateway.example/v1",
		expected: [
			["BAAI/bge-small-en-v1.5", false],
			["some/random-model", false],
		],
	},
	{
		name: "explicit embedding endpoint",
		embeddingUrl: "https://embeddings.example/v1",
		chatUrl: undefined,
		expected: [
			["BAAI/bge-small-en-v1.5", true],
			["some/random-model", true],
		],
	},
	{
		name: "official OpenRouter embedding endpoint beside a chat gateway",
		embeddingUrl: "https://openrouter.ai/api/v1",
		chatUrl: "https://chat-gateway.example/v1",
		expected: [
			["jina-embeddings-v5-omni-nano", false],
			["openai/text-embedding-3-small", true],
		],
	},
];

it.each(ROUTING_CASES)("routes API and local models with $name", ({ embeddingUrl, chatUrl, expected }) => {
	using _settings = env({
		MNEMOPI_EMBEDDING_API_URL: embeddingUrl,
		MNEMOPI_EMBEDDINGS_VIA_API: undefined,
		OPENROUTER_BASE_URL: chatUrl,
	});
	for (const [model, viaApi] of expected) expect(isApiModel(model)).toBe(viaApi);
});
