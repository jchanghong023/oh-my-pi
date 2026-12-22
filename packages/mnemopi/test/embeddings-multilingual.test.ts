import { expect, it } from "bun:test";
import { embeddingDimFor, isApiModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { environment as env } from "./helpers/Umnemopi1";

it("resolves known embedding dimensions and lets an explicit dimension override both lookup and fallback", () => {
	using _defaults = env({ MNEMOPI_EMBEDDING_DIM: undefined });
	expect(embeddingDimFor("intfloat/multilingual-e5-large")).toBe(1024);
	expect(embeddingDimFor("unknown-model")).toBe(384);
	using _override = env({ MNEMOPI_EMBEDDING_DIM: "768" });
	for (const model of ["intfloat/multilingual-e5-large", "unknown-model"]) expect(embeddingDimFor(model)).toBe(768);
});

const chatGateway = "https://chat-gateway.example/v1";
it.each([
	{ url: undefined, chatUrl: undefined, localViaApi: false },
	{ url: undefined, chatUrl: chatGateway, localViaApi: false },
	{ url: "https://embeddings.example/v1", chatUrl: undefined, localViaApi: true },
	{ url: "https://openrouter.ai/api/v1", chatUrl: chatGateway, localViaApi: false },
])("routes API and local models with embedding $url and chat $chatUrl", ({ url, chatUrl, localViaApi }) => {
	using _settings = env({
		MNEMOPI_EMBEDDING_API_URL: url,
		MNEMOPI_EMBEDDINGS_VIA_API: undefined,
		OPENROUTER_BASE_URL: chatUrl,
	});
	expect(isApiModel("openai/custom-embedding")).toBe(true);
	expect(isApiModel("my-org/text-embedding-custom")).toBe(true);
	expect(isApiModel("BAAI/bge-small-en-v1.5")).toBe(localViaApi);
	expect(isApiModel("jina-embeddings-v5-omni-nano")).toBe(localViaApi);
	expect(isApiModel("some/random-model")).toBe(localViaApi);
});
