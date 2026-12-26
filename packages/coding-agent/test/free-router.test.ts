import { afterEach, describe, expect, test, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import * as catalog from "../src/config/free-candidates";
import { JCH_FREE_MODEL } from "../src/config/jch-free";
import { ModelRegistry } from "../src/config/model-registry";
import { computeSessionContextBreakdown } from "../src/session/context-usage-runtime";
import { freeFailure, freeOrder, streamFreeModel } from "../src/session/free-router";
import { SessionManager } from "../src/session/session-manager";
import * as settingsStream from "../src/session/settings-stream-fn";
import { errorStream, textStream } from "./helpers/retry-fallback-harness";
import { testModel, useRegistryFixture } from "./helpers/t-model-3";
import { openMockSession, quietWorkerSettings } from "./helpers/Ucodingagen10";

const fast = testModel({ id: "fast" });
const vision = testModel({ id: "vision", input: ["text", "image"] });
const backup = testModel({ id: "backup" });

test("cooling down changes priority without losing the last capable model", () => {
	const ranked = [fast, vision, backup];
	const cooldowns = new Map([
		[fast.id, 10],
		[vision.id, 20],
	]);
	expect(freeOrder(ranked, { messages: [] }, cooldowns, 5)).toEqual([backup, fast, vision]);
	expect(freeOrder(ranked, { messages: [] }, cooldowns, 10)).toEqual([fast, backup, vision]);
	expect(
		freeOrder(
			ranked,
			{
				messages: [
					{ role: "user", timestamp: 1, content: [{ type: "image", mimeType: "image/png", data: "AA==" }] },
				],
			},
			cooldowns,
			5,
		),
	).toEqual([vision]);
});

test("request rejection is local to the turn, while quota and throttling have distinct recovery times", () => {
	const failure = (errorStatus: number, text: string) =>
		freeFailure(fast, { ...createProviderErrorMessage(fast, text), errorStatus });
	expect(failure(400, "invalid request").cooldown).toBeUndefined();
	expect(failure(429, "quota exhausted").cooldown).toBe(3600000);
	expect(failure(429, "Too many requests").cooldown).toBe(300000);
	expect(failure(503, "unavailable").cooldown).toBe(60000);
});

describe("jch/free conversation", () => {
	const fixture = useRegistryFixture("free-session-");
	const small = testModel({ provider: "opencode-go", id: "small", contextWindow: 16_000 });
	const wide = testModel({ provider: "opencode-go", id: "wide", contextWindow: 128_000 });
	afterEach(() => vi.restoreAllMocks());

	test("switches the context meter without changing the selector or losing history", async () => {
		const { auth, dir } = fixture;
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled in test"));
		auth.keys.setRuntime("opencode-go", "test-key");
		const settings = quietWorkerSettings();
		settings.maxContext = 30_000;
		vi.spyOn(catalog, "getLocalFreeCandidates").mockResolvedValue([small]);
		vi.spyOn(catalog, "getFreeCandidates")
			.mockResolvedValueOnce({ models: [small], refreshed: true, discoveryFailed: false })
			.mockResolvedValue({ models: [wide], refreshed: true, discoveryFailed: false });
		const sent: string[] = [];
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockReturnValue((model, context) => {
			sent.push(JSON.stringify(context.messages));
			return textStream(model, "Answered by " + model.id);
		});
		const session = await openMockSession(dir, auth, {
			model: JCH_FREE_MODEL,
			settings,
			sessionManager: SessionManager.inMemory(dir.path()),
			systemPrompt: ["Test"],
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "jch/free") notices.push(event.message);
		});
		try {
			expect(computeSessionContextBreakdown(session).contextWindow).toBe(16_000);
			await session.prompt("Remember invoice 459.");
			expect(session.getContextUsage()?.contextWindow).toBe(16_000);
			await session.prompt("Which invoice?");
			expect(sent[1]).toContain("invoice 459");
			expect(session.model).toMatchObject({ provider: "jch", id: "free" });
			expect(session.getContextUsage()?.contextWindow).toBe(30_000);
			expect(computeSessionContextBreakdown(session).contextWindow).toBe(30_000);
			expect(notices).toEqual([expect.stringMatching(/small.*免费候选.*wide/)]);
		} finally {
			await session.dispose();
		}
	});

	test("a delisted model cannot block compaction when all remaining candidates overflow", async () => {
		fixture.auth.keys.setRuntime("opencode-go", "test-key");
		const registry = new ModelRegistry(fixture.auth);
		vi.spyOn(catalog, "getFreeCandidates")
			.mockResolvedValueOnce({ models: [wide, small], refreshed: false, discoveryFailed: false })
			.mockResolvedValueOnce({ models: [small], refreshed: true, discoveryFailed: false });
		vi.spyOn(catalog, "suppressFreeCandidate").mockImplementation(() => {});
		const result = await streamFreeModel(
			JCH_FREE_MODEL,
			{ messages: [] },
			{},
			{
				registry,
				settings: quietWorkerSettings(),
				sessionId: "withdrawn",
				notify: () => {},
				dispatch: model =>
					model.id === wide.id
						? errorStream(model, { errorStatus: 404, errorMessage: "Model not found" })
						: errorStream(model, { errorId: AIError.create(AIError.Flag.ContextOverflow) }),
			},
		).result();
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(true);
	});
});
