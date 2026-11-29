import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgOffline } from "../../src/config/auxiliary-model-policy";
import { Settings } from "../../src/config/settings";
import {
	canOptimizePrompt,
	enhancePrompt,
	finalizeEnhancementResponse,
	selectEnhancementModel,
} from "../../src/modes/controllers/prompt-enhancement";

function model(provider: string, id: string) {
	const bundled = getBundledModel(provider, id);
	if (!bundled) throw new Error(`Expected bundled model ${provider}/${id}`);
	return bundled;
}

function sessionFor(
	settings: Settings,
	active: ReturnType<typeof model> | undefined,
	available: ReturnType<typeof model>[],
) {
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

const originalOmpOffline = process.env.OMP_OFFLINE;

beforeEach(() => {
	delete process.env.OMP_OFFLINE;
});

afterEach(() => {
	if (originalOmpOffline === undefined) delete process.env.OMP_OFFLINE;
	else process.env.OMP_OFFLINE = originalOmpOffline;
});

describe("prompt enhancement model selection", () => {
	it("uses the configured lightweight role normally", () => {
		const openai = model("openai", "gpt-4o");
		const anthropic = model("anthropic", "claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { smol: `${anthropic.provider}/${anthropic.id}` },
		});
		expect(selectEnhancementModel(sessionFor(settings, openai, [openai, anthropic]))?.id).toBe(anthropic.id);
	});

	it("never leaves the viewed session's provider with models.offline enabled", () => {
		const openai = model("openai", "gpt-4o");
		const anthropic = model("anthropic", "claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { smol: `${anthropic.provider}/${anthropic.id}` },
		});
		cfgOffline.override(settings, true);
		expect(selectEnhancementModel(sessionFor(settings, openai, [openai, anthropic]))).toBeUndefined();
	});

	it("refuses an intranet rewrite without a current session model", async () => {
		process.env.OMP_OFFLINE = "1";
		const openai = model("openai", "gpt-4o");
		const settings = Settings.isolated({ modelRoles: { smol: `${openai.provider}/${openai.id}` } });
		const session = sessionFor(settings, undefined, [openai]);
		await expect(enhancePrompt(session, "do it", new AbortController().signal)).rejects.toThrow(
			/requires a current session model/,
		);
	});

	it("rejects an unavailable session provider before resolving credentials when only OMP_OFFLINE is set", async () => {
		process.env.OMP_OFFLINE = "1";
		const openai = model("openai", "gpt-4o");
		const anthropic = model("anthropic", "claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { smol: `${anthropic.provider}/${anthropic.id}` },
		});
		const session = sessionFor(settings, openai, [anthropic]);
		const resolver = vi.fn(() => {
			throw new Error("resolver must not run");
		});
		session.modelRegistry = { ...session.modelRegistry, resolver };
		await expect(enhancePrompt(session, "do it", new AbortController().signal)).rejects.toThrow(
			/No openai model is available/,
		);
		expect(resolver).not.toHaveBeenCalled();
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
