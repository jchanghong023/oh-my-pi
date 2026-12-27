import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { ascendModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { TempDir } from "@oh-my-pi/pi-utils";

test("Ascend accepts new server ids and limits image input to Qwen", async () => {
	const requests: { url: string; method: string | undefined; authorization: string | null }[] = [];
	const manager = ascendModelManagerOptions({
		apiKey: "synthetic-credential",
		fetch: async (input, init) => {
			requests.push({
				url: String(input),
				method: init?.method,
				authorization: new Headers(init?.headers).get("authorization"),
			});
			return Response.json({ data: [{ id: "qwen4-35b-a3b" }, { id: "Qwen99" }, { id: "other-new" }] });
		},
	});
	const rows = await manager.fetchDynamicModels?.();
	expect(requests).toEqual([
		{
			url: "https://models.ascend.huawei.com/v1/models",
			method: "GET",
			authorization: "Bearer synthetic-credential",
		},
	]);
	if (!rows) throw new Error("Missing Ascend listing");
	const models = rows.map(row => buildModel(row));
	expect(models.map(model => model.id).sort()).toEqual(["Qwen99", "other-new", "qwen4-35b-a3b"]);
	for (const model of models) {
		expect(model).toMatchObject({
			api: "openai-completions",
			contextWindow: 200000,
			maxTokens: 32768,
			input: model.id === "other-new" ? ["text"] : ["text", "image"],
			reasoning: true,
			supportsTools: true,
		});
	}
});

test("Ascend isolates cached account rosters when a different key cannot reach discovery", async () => {
	await using dir = await TempDir.create("ascend-model-cache-");
	const cacheDbPath = dir.join("models.db");
	const load = (apiKey: string, response: Response) =>
		resolveProviderModels(
			{ ...ascendModelManagerOptions({ apiKey, fetch: async () => response }), cacheDbPath },
			"online",
		);

	const first = await load("employee-a", Response.json({ data: [{ id: "account-a-only" }] }));
	expect(first.models.map(model => model.id)).toEqual(["account-a-only"]);

	const other = await load("employee-b", new Response(null, { status: 503 }));
	expect(other.models).toEqual([]);

	const original = await load("employee-a", new Response(null, { status: 503 }));
	expect(original.models.map(model => model.id)).toEqual(["account-a-only"]);
});
