import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	getFreeCandidates,
	getLocalFreeCandidates,
	readFreeGoSnapshot,
	selectFreeGoModels,
	suppressFreeCandidate,
} from "../src/config/free-candidates";
import * as atomic from "../src/utils/atomic-file";
import { restoreEnvValue } from "./helpers/settings-test-state";

const freeChat = {
	id: "fresh-go-preview",
	name: "Fresh Go Preview",
	type: "chat",
	cost: { text: { input: { price: 0, cache: { read: 0 } }, output: { price: 0 } } },
	go: { monthly_usage: null, limited_regions: true, training: false },
	api: {
		"chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" },
		responses: { base_url: "https://opencode.ai/inference/go/openai/v1" },
	},
	recommended_api: "responses",
	modalities: { input: ["text", "image/png"], output: ["text"] },
	capabilities: {
		tools: { supported: false },
		reasoning: { supported: true, effort: ["low", "high", "max"], default: { type: "effort", value: "high" } },
	},
	limit: { context: 262_144, output: 32_768 },
};

const paid = { ...freeChat, cost: { text: { input: { price: 0 }, output: { price: 0.2 } } } };
const eligible = (...data: unknown[]) => selectFreeGoModels({ data });

const registry = {
	hasConfiguredAuth: () => true,
	getProviderBaseUrl: () => undefined,
	getProviderModels: () => [],
};

afterEach(() => vi.restoreAllMocks());

async function withCatalog(run: (file: string) => Promise<void>) {
	await using dir = await TempDir.create("free-go-");
	const root = process.env.OMP_CONFIG_ROOT;
	const offline = process.env.OMP_OFFLINE;
	try {
		restoreEnvValue("OMP_CONFIG_ROOT", dir.path());
		restoreEnvValue("OMP_OFFLINE", undefined);
		await run(path.join(dir.path(), "go-free-catalog.json"));
	} finally {
		restoreEnvValue("OMP_CONFIG_ROOT", root);
		restoreEnvValue("OMP_OFFLINE", offline);
	}
}

test("concurrent cold starts share the published catalog without another request", async () => {
	await withCatalog(async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected directory request"))
			.mockResolvedValueOnce(Response.json({ data: [freeChat] }));
		const results = await Promise.all([
			getFreeCandidates(registry, "initial"),
			getFreeCandidates(registry, "initial"),
		]);
		for (const result of results) expect(result.models.map(model => model.id)).toEqual([freeChat.id]);
		expect(results.filter(result => result.refreshed)).toHaveLength(1);
		const cached = await getFreeCandidates(registry, "initial");
		expect(cached.models.map(model => model.id)).toEqual([freeChat.id]);
		expect(cached.refreshed).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

test("expired eligibility refreshes on demand and keeps only the last reliable list if offline", async () => {
	await withCatalog(async file => {
		const fetchedAt = Date.now() - 60 * 60_000;
		await Bun.write(file, JSON.stringify({ version: 1, fetchedAt, data: [freeChat] }));
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

		const fallback = await getFreeCandidates(registry, "initial");
		expect(fallback.models.map(model => model.id)).toEqual([freeChat.id]);
		expect(fallback).toMatchObject({ refreshed: true, discoveryFailed: true });

		fetch.mockResolvedValueOnce(Response.json({ data: [paid] }));
		expect(await getFreeCandidates(registry, "initial")).toEqual({
			models: [],
			refreshed: true,
			discoveryFailed: false,
		});
		expect(await getFreeCandidates(registry, "initial")).toEqual({
			models: [],
			refreshed: false,
			discoveryFailed: false,
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

test("manual refresh replaces a still-fresh list and revokes a repriced model", async () => {
	await withCatalog(async file => {
		const replacement = { ...freeChat, id: "replacement" };
		await Bun.write(file, JSON.stringify({ version: 1, fetchedAt: Date.now(), data: [freeChat] }));
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [paid, replacement] }));

		const result = await getFreeCandidates(registry, "update");
		expect(result.models.map(model => model.id)).toEqual([replacement.id]);
		expect(readFreeGoSnapshot(await Bun.file(file).json(), Date.now()).map(model => model.id)).toEqual([
			replacement.id,
		]);
	});
});

test("local capacity uses cached restrictions without asking the official catalog", async () => {
	await withCatalog(async file => {
		const fetchedAt = Date.now() - 60 * 60_000;
		const withdrawn = { ...freeChat, id: "withdrawn" };
		await Bun.write(file, JSON.stringify({ version: 1, fetchedAt, data: [freeChat, withdrawn] }));
		suppressFreeCandidate(withdrawn.id);

		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected directory request"));
		expect((await getLocalFreeCandidates(registry)).map(model => model.id)).toEqual([freeChat.id]);
		expect(fetch).not.toHaveBeenCalled();
	});
});

test("only reviewed Go models survive an unreachable first catalog; an empty official list supersedes them", async () => {
	await withCatalog(async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		const fallback = await getFreeCandidates(registry, "initial");
		expect(fallback.models.map(model => model.id).sort()).toEqual([
			"beam-contributor",
			"iceman-contributor-free",
			"subq-savant-1.4-free",
		]);
		expect(fallback.refreshed).toBe(true);
		fetch.mockResolvedValueOnce(Response.json({ data: [paid] }));
		expect((await getFreeCandidates(registry, "initial")).models).toEqual([]);
		expect((await getFreeCandidates(registry, "initial")).models).toEqual([]);
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

test("failed publication blocks the previous list across reads until a successful refresh", async () => {
	await withCatalog(async file => {
		await Bun.write(file, JSON.stringify({ version: 1, fetchedAt: Date.now(), data: [freeChat] }));
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		const write = vi.spyOn(atomic, "writeFileAtomically").mockRejectedValue(new Error("disk full"));
		fetch.mockResolvedValueOnce(Response.json({ data: [paid] }));
		await expect(getFreeCandidates(registry, "update")).rejects.toThrow("disk full");
		expect((await getFreeCandidates(registry, "initial")).models).toEqual([]);
		expect((await getFreeCandidates(registry, "retry")).models).toEqual([]);
		const replacement = { ...freeChat, id: "replacement" };
		fetch.mockResolvedValueOnce(Response.json({ data: [replacement] }));
		expect((await getFreeCandidates(registry, "retry")).models.map(m => m.id)).toEqual(["replacement"]);
		expect((await getFreeCandidates(registry, "initial")).models).toEqual([]);
		write.mockRestore();
		fetch.mockResolvedValueOnce(Response.json({ data: [replacement] }));
		await getFreeCandidates(registry, "update");
		expect((await getFreeCandidates(registry, "initial")).models.map(m => m.id)).toEqual(["replacement"]);
	});
});

test("constructs an executable Go chat model for a new catalog ID using its published route and limits", () => {
	expect(eligible(freeChat)).toMatchObject([
		{
			id: "fresh-go-preview",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/inference/go/openai/v1",
			api: "openai-responses",
			input: ["text", "image"],
			contextWindow: 262_144,
			maxTokens: 32_768,
			supportsTools: false,
		},
	]);
});

test("explicit zero prices never permit paid quotas, unpriced inputs, surcharges, or non-chat rows", () => {
	const text = freeChat.cost.text;
	expect(
		eligible(
			{ ...freeChat, id: "missing-output", cost: { text: { input: text.input } } },
			{ ...freeChat, id: "unknown-price", cost: { text: { input: { price: "0" }, output: text.output } } },
			{ ...paid, id: "now-paid" },
			{ ...freeChat, id: "quota", go: { monthly_usage: { go: 15 } } },
			{ ...freeChat, id: "unknown-quota", go: {} },
			{ ...freeChat, id: "audio-fee", cost: { text, audio: { input: { price: 1 } } } },
			{ ...freeChat, id: "tiered", cost: { text: { ...text, output: { price: 0, overrides: [{ price: 1 }] } } } },
			{ ...freeChat, id: "retired", status: "unavailable" },
			{ ...freeChat, id: "not-chat", type: "decision" },
			{ ...freeChat, id: "wrong-host", api: { responses: { base_url: "https://opencode.ai/inference/v1" } } },
		),
	).toEqual([]);
	expect(eligible(freeChat, paid)).toEqual([]);
	expect(eligible(freeChat, { ...freeChat, type: "embedding" })).toEqual([]);
});

test("a valid snapshot remains authoritative; replacement revokes missing and repriced IDs", () => {
	const now = 2_000_000_000_000;
	const snapshot = { version: 1, fetchedAt: now - 10 * 86_400_000, data: [freeChat, { ...freeChat, id: "delisted" }] };
	expect(readFreeGoSnapshot(snapshot, now).map(model => model.id)).toEqual(["fresh-go-preview", "delisted"]);
	expect(readFreeGoSnapshot({ ...snapshot, fetchedAt: now, data: [paid] }, now)).toEqual([]);
	expect(readFreeGoSnapshot({ ...snapshot, fetchedAt: now, data: [] }, now)).toEqual([]);
	expect(readFreeGoSnapshot({ ...snapshot, data: null }, now)).toEqual([]);
	expect(readFreeGoSnapshot({ ...snapshot, fetchedAt: now + 1 }, now)).toEqual([]);
	expect(readFreeGoSnapshot({ ...snapshot, version: 0 }, now)).toEqual([]);
});
