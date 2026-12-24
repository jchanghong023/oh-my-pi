import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ascendModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

test("Ascend accepts new server ids and limits image input to Qwen", async () => {
	const manager = ascendModelManagerOptions({
		apiKey: "synthetic-credential",
		fetch: async () => Response.json({ data: [{ id: "qwen4-35b-a3b" }, { id: "Qwen99" }, { id: "other-new" }] }),
	});
	const rows = await manager.fetchDynamicModels?.();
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
