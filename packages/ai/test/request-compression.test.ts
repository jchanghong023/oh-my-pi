import { afterEach, describe, expect, it } from "bun:test";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { wrapFetchForCopilotFallback } from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { REQUEST_BODY_LIMIT, REQUEST_SIZE_EXCEEDED, type RequestBudget } from "@oh-my-pi/pi-ai/utils/request-budget";
import {
	isHttpSizeRefusal,
	resetRequestCompressionForTesting,
	wrapFetchForRequestCompression,
} from "@oh-my-pi/pi-ai/utils/request-compression";
import { transportFetch, withTransportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { COPILOT_CHAT_INTEGRATION_ID } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/uai7";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages?beta=true";
const COPILOT_URL = "https://api.individual.githubcopilot.com/chat/completions";
const LARGE_BODY = JSON.stringify({ messages: [{ role: "user", content: "hello world ".repeat(500) }] });

function model(provider: string, api: Api, baseUrl: string): Model {
	return testModel({
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl,
		contextWindow: 128000,
	});
}

const anthropic = model("anthropic", "anthropic-messages", "https://api.anthropic.com");
const codex = model("openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api");
const codexUrl = `${codex.baseUrl}/codex/responses`;
const copilot = model("github-copilot", "openai-completions", "https://api.individual.githubcopilot.com");

interface Captured {
	body: RequestInit["body"];
	headers: Record<string, string | undefined>;
}

function captureFetch(responses: Response[]): { calls: Captured[]; fetch: FetchImpl } {
	const calls: Captured[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		calls.push({ body: init?.body, headers: init?.headers as Record<string, string | undefined> });
		return responses.shift() ?? new Response("{}", { status: 200 });
	};
	return { calls, fetch };
}

const post = (headers: Record<string, string> = { "Content-Type": "application/json" }) => ({
	method: "POST",
	headers,
	body: LARGE_BODY,
});

const decode = (body: RequestInit["body"], decoder: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array) =>
	new TextDecoder().decode(decoder(body as Uint8Array<ArrayBuffer>));

const invalidAnthropicRequest = (message: string, details?: { error_code: string }) =>
	Response.json({ type: "error", error: { type: "invalid_request_error", message, details } }, { status: 400 });
const anthropicRejection = () =>
	invalidAnthropicRequest("Request body is not valid gzip.", { error_code: "request_body_encoding_invalid" });
const copilotRejection = () =>
	Response.json({ error: { message: "Failed to read request body.", code: "invalid_request_body" } }, { status: 400 });
const proxyPage = (status: number) =>
	new Response("<html><body>Compressed uploads are blocked.</body></html>", {
		status,
		headers: { "Content-Type": "text/html" },
	});

afterEach(() => resetRequestCompressionForTesting());

describe("bounded HTTP transport", () => {
	const large = "中".repeat(40_000);
	const go = model("opencode-go", "openai-completions", "https://opencode.ai/zen/go/v1");
	const goUrl = `${go.baseUrl}/chat/completions`;
	const encoding = (call: Captured) => new Headers(call.headers as Record<string, string>).get("content-encoding");

	it("admits the exact UTF-8 limit and refuses an extra byte without retrying or dispatching", async () => {
		const sent: RequestInit["body"][] = [];
		const events: string[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			events.push("upload");
			sent.push(init?.body);
			return Response.json({});
		};
		const budget: RequestBudget = {
			httpOnly: false,
			beforePromptDispatch: () => events.push("commit"),
		};
		const bounded = withTransportFetch(go, { fetch, requestBudget: budget }).fetch;
		const body = "中".repeat(33_333) + "a";
		let retries = 0;
		await expect(
			fetchWithRetry(goUrl, {
				fetch: bounded,
				method: "POST",
				body: `${body}b`,
				defaultDelayMs: 0,
				onRetry: () => retries++,
			}),
		).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		expect(budget.rejected).toEqual({ bytes: 100_001, incremental: false });
		await expect(bounded(new Request(goUrl, { method: "POST", body: `${body}b` }))).rejects.toThrow(
			REQUEST_SIZE_EXCEEDED,
		);
		expect(retries).toBe(0);
		expect(events).toEqual([]);

		await bounded(goUrl, { method: "POST", body });
		await bounded(goUrl, { method: "POST", body: "retry" });
		expect(events).toEqual(["commit", "upload", "upload"]);
		expect(sent).toEqual([body, "retry"]);
	});

	it.each([80_000, 120_000])(
		"enforces a custom %i-byte limit on the transmitted body, not the source",
		async maxUploadBytes => {
			const { calls, fetch } = captureFetch([]);
			const budget: RequestBudget = { httpOnly: true, maxUploadBytes };
			const send = transportFetch(codex, fetch, undefined, undefined, budget);
			const exact = "x".repeat(maxUploadBytes);
			const above = `${exact}x`;
			await (await send(codexUrl, { ...post(), body: above })).body?.cancel();
			const plain = post({ "content-encoding": "identity" });
			await (await send(codexUrl, { ...plain, body: exact })).body?.cancel();
			await expect(send(codexUrl, { ...plain, body: above })).rejects.toThrow(`${maxUploadBytes} bytes`);
			expect(calls.map(encoding)).toEqual(["zstd", "identity"]);
			expect(decode(calls[0].body, Bun.zstdDecompressSync)).toBe(above);
			expect(calls[1].body).toBe(exact);
		},
	);

	it("sends 94,999 UTF-8 bytes but pauses 95,000 until handoff has been considered", async () => {
		const { calls, fetch } = captureFetch([]);
		const budget: RequestBudget = { httpOnly: true, handoffAt: 95_000 };
		const bounded = transportFetch(go, fetch, undefined, undefined, budget);
		const below = "中".repeat(31_666) + "a";
		const request = { ...post(), body: `${below}b` };

		await bounded(goUrl, { ...post(), body: below });
		await expect(bounded(goUrl, request)).rejects.toThrow(/handoff/);
		expect(budget.rejected).toEqual({ bytes: 95_000, incremental: false });
		expect(calls.map(call => call.body)).toEqual([below]);

		delete budget.handoffAt;
		await bounded(goUrl, request);
		expect(calls.map(call => call.body)).toEqual([below, request.body]);
	});

	it("pauses a fitting 96,000-byte plain fallback after Codex rejects the smaller Zstd upload", async () => {
		const { calls, fetch } = captureFetch([proxyPage(415)]);
		const budget: RequestBudget = { httpOnly: true, handoffAt: 95_000 };
		const bounded = transportFetch(codex, fetch, undefined, undefined, budget);
		const request = { ...post(), body: "中".repeat(32_000) };

		await expect(bounded(codexUrl, request)).rejects.toThrow(/handoff/);
		expect(budget.rejected).toEqual({ bytes: 96_000, incremental: false });
		expect(calls.map(encoding)).toEqual(["zstd"]);
		expect(decode(calls[0].body, Bun.zstdDecompressSync)).toBe(request.body);

		delete budget.handoffAt;
		await bounded(codexUrl, request);
		expect(calls.map(encoding)).toEqual(["zstd", null]);
		expect(calls[1].body).toBe(request.body);
	});

	it.each([400, 415])("returns Codex JSON %i intact and preflights the next conversation attempt", async status => {
		const error = { error: { message: "Invalid request" } };
		const { calls, fetch } = captureFetch([Response.json(error, { status })]);
		const first: RequestBudget = { httpOnly: true, attempt: 0, handoffAt: 95_000 };
		const request = { ...post(), body: "中".repeat(32_000) };
		const response = await transportFetch(codex, fetch, undefined, undefined, first)(codexUrl, request);
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual(error);
		expect(calls.map(encoding)).toEqual(["zstd"]);

		const retry: RequestBudget = { ...first, attempt: 1 };
		const bounded = transportFetch(codex, fetch, undefined, undefined, retry);
		await expect(bounded(codexUrl, request)).rejects.toThrow(/handoff/);
		delete retry.handoffAt;
		await expect(bounded(codexUrl, { ...request, body: large })).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		expect(calls.map(encoding)).toEqual(["zstd"]);
		await (await bounded(codexUrl, request)).body?.cancel();
		expect(calls.map(encoding)).toEqual(["zstd", null]);
		expect(calls[1].body).toBe(request.body);
	});

	it("remembers a successful plain Codex retry only for bounded requests to that gateway", async () => {
		const { calls, fetch } = captureFetch([proxyPage(415)]);
		const first: RequestBudget = { httpOnly: true, attempt: 0 };
		const send = async (budget: RequestBudget) => {
			const response = await transportFetch(codex, fetch, undefined, undefined, budget)(codexUrl, post());
			await response.body?.cancel();
			return response.status;
		};
		expect(await send(first)).toBe(415);
		expect(await send({ ...first, attempt: 1 })).toBe(200);
		await send({ httpOnly: true, attempt: 0 });
		await wrapFetchForRequestCompression(fetch, codex)(codexUrl, post());
		const other = await transportFetch(copilot, fetch, undefined, undefined, { httpOnly: true })(COPILOT_URL, post());
		await other.body?.cancel();
		expect(calls.map(encoding)).toEqual(["zstd", null, null, "zstd", "zstd"]);
		expect(calls[2]!.body).toBe(LARGE_BODY);
	});

	it("checks compressed upload bytes and refuses oversized raw fallback before dispatch", async () => {
		const { calls, fetch } = captureFetch([Response.json({}), anthropicRejection()]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(anthropic, fetch, undefined, undefined, budget);
		const wrapped = wrapFetchForRequestCompression(bounded, anthropic);
		const request = { ...post({ "Content-Length": String(Buffer.byteLength(large)) }), body: large };
		expect((await wrapped(ANTHROPIC_URL, request)).ok).toBe(true);
		expect((calls[0].body as Uint8Array).byteLength).toBeLessThanOrEqual(REQUEST_BODY_LIMIT);
		expect(new Headers(calls[0].headers as Record<string, string>).has("content-length")).toBe(false);
		await expect(wrapped(ANTHROPIC_URL, request)).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		expect(calls.map(encoding)).toEqual(["gzip", "gzip"]);
		expect(decode(calls[1].body, Bun.gunzipSync)).toBe(large);
		expect(budget.rejected).toEqual({ bytes: Buffer.byteLength(large), incremental: false });
	});

	it("passes a local refusal through the Anthropic client and sends only a fitting plain projection", async () => {
		const { calls, fetch } = captureFetch([anthropicRejection()]);
		const initial: RequestBudget = { httpOnly: false };
		const client = new AnthropicMessagesClient({
			apiKey: "test",
			maxRetries: 1,
			fetch: transportFetch(anthropic, fetch, undefined, undefined, initial),
		});
		const request = client.messages.create({
			model: anthropic.id,
			max_tokens: 64,
			messages: [{ role: "user", content: large }],
			stream: true,
		});
		await expect(request.asResponse()).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		expect(calls.map(encoding)).toEqual(["gzip"]);

		const next: RequestBudget = { httpOnly: false, rejectedEncodings: initial.rejectedEncodings };
		const bounded = transportFetch(anthropic, fetch, undefined, undefined, next);
		await expect(bounded(ANTHROPIC_URL, { ...post(), body: large })).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		const fitted = `${large.slice(0, 30_000)} KEEP-ME`;
		expect((await bounded(ANTHROPIC_URL, { ...post(), body: fitted })).ok).toBe(true);
		expect(calls.map(encoding)).toEqual(["gzip", null]);
		expect(calls[1]?.body).toBe(fitted);

		// A changed projection succeeding does not confirm a global encoding incompatibility.
		const independent = transportFetch(anthropic, fetch, undefined, undefined, { httpOnly: false });
		expect((await independent(ANTHROPIC_URL, { ...post(), body: large })).ok).toBe(true);
		expect(calls.map(encoding)).toEqual(["gzip", null, "gzip"]);
	});

	it("uses another supported encoding before refusing an oversized raw fallback", async () => {
		const { calls, fetch } = captureFetch([copilotRejection()]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(copilot, fetch, undefined, undefined, budget);
		const response = await bounded(COPILOT_URL, { ...post(), body: large });
		expect(response.ok).toBe(true);
		await bounded(COPILOT_URL, { ...post(), body: large });
		expect(calls.map(encoding)).toEqual(["zstd", "gzip", "gzip"]);
		expect(decode(calls[1].body, Bun.gunzipSync)).toBe(large);
		expect(budget.rejected).toBeUndefined();
	});

	it("records an HTTP 413 on a compressed upload using the original byte count", async () => {
		const error = { error: { message: "upload rejected" } };
		const refusal = Response.json(error, { status: 413 });
		const { calls, fetch } = captureFetch([refusal]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(copilot, fetch, undefined, undefined, budget);

		const response = await bounded(COPILOT_URL, { ...post(), body: large });

		expect(calls.map(encoding)).toEqual(["zstd"]);
		expect(response).toBe(refusal);
		expect(isHttpSizeRefusal(response)).toBe(true);
		expect(await response.json()).toEqual(error);
		expect(budget.rejected).toEqual({ bytes: Buffer.byteLength(large), incremental: false, remote: true });
	});

	it("does not repeat a rejected Anthropic upload even when a gateway adds x-should-retry", async () => {
		const refusal = new Response("payload too large", {
			status: 413,
			headers: { "x-should-retry": "true", "retry-after-ms": "1" },
		});
		const { calls, fetch } = captureFetch([refusal]);
		const client = new AnthropicMessagesClient({
			apiKey: "test",
			maxRetries: 1,
			fetch: transportFetch(anthropic, fetch, undefined, undefined, { httpOnly: false }),
		});
		const request = client.messages.create({
			model: anthropic.id,
			max_tokens: 64,
			messages: [{ role: "user", content: large }],
			stream: true,
		});
		await expect(request.asResponse()).rejects.toMatchObject({ status: 413 });
		expect(calls).toHaveLength(1);
	});

	it("records an HTTP 413 on a plain upload even with no refusal body", async () => {
		const refusal = new Response(null, { status: 413 });
		const { calls, fetch } = captureFetch([refusal]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(go, fetch, undefined, undefined, budget);
		const body = new Blob(["中"]);

		expect(await bounded(goUrl, { method: "POST", body })).toBe(refusal);
		expect(calls.map(encoding)).toEqual([null]);
		expect(budget.rejected).toEqual({ bytes: body.size, incremental: false, remote: true });
	});

	it.each<[string, Response]>([
		["plain text", new Response("Request body is too large", { status: 403 })],
		[
			"JSON",
			Response.json({ error: { code: "request_body_too_large" } }, { status: 403, headers: { via: "1.1 edge" } }),
		],
	])("surfaces a %s size refusal without retrying another encoding or Copilot identity", async (_format, refusal) => {
		const { calls, fetch } = captureFetch([refusal]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(copilot, fetch, undefined, undefined, budget);
		const send = wrapFetchForCopilotFallback(bounded, true);

		const response = await send(COPILOT_URL, {
			...post({ "Content-Type": "application/json", "Copilot-Integration-Id": COPILOT_CHAT_INTEGRATION_ID }),
			body: large,
		});

		expect(calls.map(encoding)).toEqual(["zstd"]);
		expect(response.status).toBe(403);
		expect(isHttpSizeRefusal(response)).toBe(true);
		expect(response).toBe(refusal);
		expect(budget.rejected).toEqual({ bytes: Buffer.byteLength(large), incremental: false, remote: true });
	});

	it("preserves a provider access error forwarded through a gateway near the wire limit", async () => {
		const error = { error: { code: "model_access_blocked", message: "Forbidden" } };
		const refusal = Response.json(error, { status: 403, headers: { via: "1.1 edge" } });
		const { calls, fetch } = captureFetch([refusal]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(go, fetch, undefined, undefined, budget);

		const response = await bounded(goUrl, { method: "POST", body: "a".repeat(REQUEST_BODY_LIMIT - 1) });

		expect(await response.json()).toEqual(error);
		expect(isHttpSizeRefusal(response)).toBe(false);
		expect(budget.rejected).toBeUndefined();
		expect(calls).toHaveLength(1);
	});

	it("records a gateway 403 for a plain upload near the wire limit", async () => {
		const gateway = "<html><title>Forbidden by gateway</title></html>";
		const { calls, fetch } = captureFetch([new Response(gateway, { status: 403 })]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(go, fetch, undefined, undefined, budget);
		const body = "a".repeat(REQUEST_BODY_LIMIT - 1);

		const response = await bounded(goUrl, { method: "POST", body });

		expect(calls.map(encoding)).toEqual([null]);
		expect(response.status).toBe(403);
		expect(await response.text()).toBe(gateway);
		expect(budget.rejected).toEqual({ bytes: body.length, incremental: false, remote: true });
	});

	it.each<[number, string | null]>([
		[403, null],
		[403, "<html><title>Forbidden by gateway</title></html>"],
		[403, "<html><title>Access Denied</title></html>"],
		[403, '{"error":"Your workspace does not have permission for this model"}'],
		[407, "<html>Proxy Authentication Required</html>"],
		[429, "<html>Too Many Requests</html>"],
	])("does not treat unrelated HTTP %i as a large-upload refusal", async (status, error) => {
		const { calls, fetch } = captureFetch([new Response(error, { status })]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(copilot, fetch, undefined, undefined, budget);

		const response = await bounded(COPILOT_URL, { ...post(), body: large });

		expect(calls.map(encoding)).toEqual(["zstd"]);
		expect(response.status).toBe(status);
		expect(isHttpSizeRefusal(response)).toBe(false);
		expect(await response.text()).toBe(error ?? "");
		expect(budget.rejected).toBeUndefined();
	});

	it("still negotiates another encoding for an encoding-specific gateway 403", async () => {
		const refusal = new Response("<html>Unsupported Content-Encoding: zstd</html>", { status: 403 });
		const { calls, fetch } = captureFetch([refusal]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(copilot, fetch, undefined, undefined, budget);

		expect((await bounded(COPILOT_URL, { ...post(), body: large })).ok).toBe(true);
		expect(calls.map(encoding)).toEqual(["zstd", "gzip"]);
		expect(budget.rejected).toBeUndefined();
	});

	it("does not treat a small compressed gateway 403 as a size refusal", async () => {
		const { calls, fetch } = captureFetch([proxyPage(403), proxyPage(403)]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(anthropic, fetch, undefined, undefined, budget);

		expect((await bounded(ANTHROPIC_URL, post())).status).toBe(403);
		expect(calls.map(encoding)).toEqual(["gzip", null]);
		expect(budget.rejected).toBeUndefined();
	});

	it("retains the normal raw resend on a large gateway 403 without a budget", async () => {
		const { calls, fetch } = captureFetch([proxyPage(403)]);
		const direct = transportFetch(anthropic, fetch);
		const unbounded = wrapFetchForRequestCompression(direct, anthropic);

		expect((await unbounded(ANTHROPIC_URL, { ...post(), body: large })).ok).toBe(true);
		expect(calls.map(encoding)).toEqual(["gzip", null]);
		expect(calls[1].body).toBe(large);
	});

	it("never dispatches a body that remains oversized after compression", async () => {
		const { calls, fetch } = captureFetch([]);
		const budget: RequestBudget = { httpOnly: false };
		const bounded = transportFetch(anthropic, fetch, undefined, undefined, budget);
		const body = new Uint8Array(2 * REQUEST_BODY_LIMIT);
		let state = 0x12345678;
		for (let i = 0; i < body.length; i++) {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			body[i] = state;
		}
		await expect(bounded(ANTHROPIC_URL, { method: "POST", body })).rejects.toThrow(REQUEST_SIZE_EXCEEDED);
		expect(calls).toHaveLength(0);
		expect(budget.rejected).toEqual({ bytes: body.byteLength, incremental: false });
	});

	it("does not recompress a valid raw fallback in a nested compression wrapper", async () => {
		const { calls, fetch } = captureFetch([anthropicRejection()]);
		const nested = wrapFetchForRequestCompression(fetch, anthropic);
		const bounded = withTransportFetch(anthropic, { fetch: nested }, { httpOnly: false });
		const response = await bounded.fetch(ANTHROPIC_URL, post());
		expect(response.ok).toBe(true);
		expect(calls.map(encoding)).toEqual(["gzip", null]);
		expect(calls[1].body).toBe(LARGE_BODY);
	});

	it("records an oversized Go request against the replacement budget after rewrapping", async () => {
		const { calls, fetch } = captureFetch([]);
		const previousBudget: RequestBudget = { httpOnly: false };
		const requestBudget: RequestBudget = { httpOnly: false };
		const wrapped = withTransportFetch(go, { fetch, requestBudget: previousBudget });
		const updated = withTransportFetch(go, { ...wrapped, requestBudget });

		await expect(updated.fetch(goUrl, { ...post(), body: large })).rejects.toThrow(REQUEST_SIZE_EXCEEDED);

		expect(calls).toHaveLength(0);
		expect(previousBudget.rejected).toBeUndefined();
		expect(requestBudget.rejected).toEqual({ bytes: Buffer.byteLength(large), incremental: false });
	});
});

describe("wrapFetchForRequestCompression", () => {
	it("gzips large bodies to the official Anthropic API without disturbing other headers", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, post());

		expect(calls[0].headers).toEqual({ "Content-Type": "application/json", "Content-Encoding": "gzip" });
		expect(decode(calls[0].body, Bun.gunzipSync)).toBe(LARGE_BODY);
	});

	it("zstd-compresses large bodies to the first-party Copilot API", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(calls[0].headers["Content-Encoding"]).toBe("zstd");
		expect(decode(calls[0].body, Bun.zstdDecompressSync)).toBe(LARGE_BODY);
	});

	it("leaves proxies, unverified Copilot hosts, providers without rules, and tiny bodies uncompressed", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, anthropic)("https://gateway.example/anthropic/v1/messages", post());
		await wrapFetchForRequestCompression(fetch, copilot)("https://copilot-api.acme.ghe.com/chat/completions", post());
		const relay = model("deepseek", "openai-completions", "https://api.deepseek.com");
		await wrapFetchForRequestCompression(fetch, relay)("https://api.deepseek.com/chat/completions", post());
		await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, { method: "POST", body: '{"model":"x"}' });

		expect(calls.map(call => call.body)).toEqual([LARGE_BODY, LARGE_BODY, LARGE_BODY, '{"model":"x"}']);
		expect(calls[0].headers).toEqual({ "Content-Type": "application/json" });
	});

	it("resends uncompressed after an encoding rejection and stops compressing for that host only", async () => {
		const { calls, fetch } = captureFetch([anthropicRejection()]);
		const toAnthropic = wrapFetchForRequestCompression(fetch, anthropic);

		const response = await toAnthropic(ANTHROPIC_URL, post());
		await toAnthropic(ANTHROPIC_URL, post());
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(response.status).toBe(200);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(["gzip", undefined, undefined, "zstd"]);
		expect(calls[1].body).toBe(LARGE_BODY);
	});

	type RetryCase = [string, Model, string, () => Response[], number[], Array<string | undefined>];
	it.each<RetryCase>([
		["proxy HTML 403", anthropic, ANTHROPIC_URL, () => [proxyPage(403)], [200, 200], ["gzip", undefined, undefined]],
		["proxy HTML 415", anthropic, ANTHROPIC_URL, () => [proxyPage(415)], [200, 200], ["gzip", undefined, undefined]],
		[
			"proxy strips Content-Encoding",
			anthropic,
			ANTHROPIC_URL,
			() => [invalidAnthropicRequest("The request body is not valid JSON: expected value at line 1 column 1")],
			[200, 200],
			["gzip", undefined, undefined],
		],
		[
			"proxy also denies the raw request",
			anthropic,
			ANTHROPIC_URL,
			() => [proxyPage(403), proxyPage(403), proxyPage(403)],
			[403, 403],
			["gzip", undefined, "gzip"],
		],
		[
			"raw request reaches a provider JSON error",
			anthropic,
			ANTHROPIC_URL,
			() => [
				proxyPage(403),
				Response.json({ error: { message: "Model not accessible." } }, { status: 403 }),
				proxyPage(403),
			],
			[403, 200],
			["gzip", undefined, "gzip", undefined],
		],
		[
			"Copilot rejects zstd but accepts fallback",
			copilot,
			COPILOT_URL,
			() => [copilotRejection()],
			[200, 200],
			["zstd", undefined, "gzip"],
		],
		[
			"Copilot rejects zstd and the raw request",
			copilot,
			COPILOT_URL,
			() => [copilotRejection(), copilotRejection()],
			[400, 200],
			["zstd", undefined, "zstd"],
		],
	])("selects next encodings when %s", async (_name, model, url, responses, statuses, encodings) => {
		const { calls, fetch } = captureFetch(responses());
		const send = wrapFetchForRequestCompression(fetch, model);
		expect([(await send(url, post())).status, (await send(url, post())).status]).toEqual(statuses);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(encodings);
		for (const [index, encoding] of encodings.entries()) {
			const body = calls[index]?.body;
			const plain =
				encoding === "gzip"
					? decode(body, Bun.gunzipSync)
					: encoding === "zstd"
						? decode(body, Bun.zstdDecompressSync)
						: body;
			expect(plain).toBe(LARGE_BODY);
		}
	});

	it("surfaces unrelated 400s once, with the error body still readable", async () => {
		const error = '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}';
		const { calls, fetch } = captureFetch([new Response(error, { status: 400 })]);

		const response = await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, post());

		expect(calls).toHaveLength(1);
		expect(await response.text()).toBe(error);
	});

	it("surfaces a host's own JSON 403 once, even where every 400/415 is re-checked", async () => {
		const error = '{"error":{"message":"Your workspace does not have access to this model."}}';
		const { calls, fetch } = captureFetch([new Response(error, { status: 403 })]);

		const response = await wrapFetchForRequestCompression(fetch, codex)(codexUrl, post());

		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(["zstd"]);
		expect(await response.text()).toBe(error);
	});
});
