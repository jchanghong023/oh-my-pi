import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";

test.each(["qwen4-35b-a3b", "glm-5.3-flash"])("Ascend offers %s with a 200K-token context", id => {
	const spec = seedModels<"anthropic-messages">("ascend").find(model => model.id === id);
	if (!spec) throw new Error(`Ascend does not offer ${id}`);
	expect(buildModel(spec)).toMatchObject({ api: "anthropic-messages", contextWindow: 200_000 });
});
