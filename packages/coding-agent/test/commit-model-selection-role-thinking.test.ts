import { describe, expect, it, spyOn } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolvePrimaryModel, resolveSmolModel } from "@oh-my-pi/pi-coding-agent/commit/model-selection";
import * as companyProvider from "@oh-my-pi/pi-coding-agent/config/company-provider";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function getModelOrThrow(id: string) {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected model ${id}`);
	return model;
}

describe("commit role thinking selection", () => {
	it("returns explicit thinking for commit and smol roles, including alias overrides", async () => {
		const defaultModel = getModelOrThrow("claude-sonnet-4-5");
		const commitModel = getModelOrThrow("claude-opus-4-5");
		const settings = Settings.isolated({
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}:high`,
				commit: `${commitModel.provider}/${commitModel.id}:low`,
				smol: "@default:minimal",
			},
		});
		const authStorage = createInMemoryAuthStorage();
		try {
			const registry = {
				getAvailable: () => [defaultModel, commitModel],
				getApiKey: async () => "test-key",
				getApiKeyForProvider: async () => "test-key",
				getApiKeyWithCredentialForProvider: async () => "test-key",
				authStorage,
				resolver: () => async () => "test-key",
			};

			const primary = await resolvePrimaryModel(undefined, settings, registry);
			expect(primary.model.id).toBe(commitModel.id);
			expect(primary.thinkingLevel).toBe(Effort.Low);

			const smol = await resolveSmolModel(settings, registry, commitModel, "fallback-key");
			expect(smol.model.id).toBe(defaultModel.id);
			expect(smol.thinkingLevel).toBe(Effort.Minimal);

			using _ = spyOn(companyProvider, "getCompanyConfigError").mockReturnValue("Invalid Claude settings");
			settings.setModelRole("commit", "company/Qwen3.6-35B-A3B:low");
			await expect(resolvePrimaryModel(undefined, settings, registry)).rejects.toThrow("Invalid Claude settings");
			expect((await resolvePrimaryModel("@smol", settings, registry)).model.id).toBe(defaultModel.id);
		} finally {
			authStorage.close();
		}
	});
});
