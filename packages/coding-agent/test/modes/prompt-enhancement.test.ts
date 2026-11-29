import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgOffline } from "../../src/config/auxiliary-model-policy";
import { Settings } from "../../src/config/settings";
import {
	canOptimizePrompt,
	finalizeEnhancementResponse,
	selectEnhancementModel,
} from "../../src/modes/controllers/prompt-enhancement";

function model(provider: string, id: string) {
	const bundled = getBundledModel(provider, id);
	if (!bundled) throw new Error(`Expected bundled model ${provider}/${id}`);
	return bundled;
}

function sessionFor(settings: Settings, active: ReturnType<typeof model>, available: ReturnType<typeof model>[]) {
	return {
		settings,
		model: active,
		sessionId: "prompt-enhancement-test",
		messages: [],
		modelRegistry: {
			getAvailable: () => available,
			getAll: () => available,
			getError: () => undefined,
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(item => providers.has(item.provider)),
			resolver: () => async () => "test-key",
		},
	};
}

describe("prompt enhancement model selection", () => {
	it("uses the configured lightweight role normally", () => {
		const openai = model("openai", "gpt-4o");
		const anthropic = model("anthropic", "claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { smol: `${anthropic.provider}/${anthropic.id}` },
		});
		expect(selectEnhancementModel(sessionFor(settings, openai, [openai, anthropic]))?.id).toBe(anthropic.id);
	});

	it("never leaves the viewed session's provider in company intranet mode", () => {
		const openai = model("openai", "gpt-4o");
		const anthropic = model("anthropic", "claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { smol: `${anthropic.provider}/${anthropic.id}` },
		});
		cfgOffline.override(settings, true);
		expect(selectEnhancementModel(sessionFor(settings, openai, [openai, anthropic]))).toBeUndefined();
	});
});

describe("prompt enhancement gate", () => {
	it("blocks empty drafts and image or video attachments", () => {
		expect(canOptimizePrompt("   \n", 0)).toEqual({ ok: false, reason: "empty" });
		expect(canOptimizePrompt("do it", 1)).toEqual({ ok: false, reason: "attachments" });
		expect(canOptimizePrompt("do it", 0)).toEqual({ ok: true });
	});
});

describe("prompt enhancement response", () => {
	const response = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
		({ content, stopReason }) as AssistantMessage;

	it("returns the rewritten text", () => {
		expect(finalizeEnhancementResponse(response([{ type: "text", text: "clear ask" }], "stop"))).toBe("clear ask");
	});

	it("rejects truncated and empty rewrites", () => {
		expect(() => finalizeEnhancementResponse(response([{ type: "text", text: "partial" }], "length"))).toThrow(
			"truncated",
		);
		expect(() => finalizeEnhancementResponse(response([], "stop"))).toThrow("empty");
	});
});
