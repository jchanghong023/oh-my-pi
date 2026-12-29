import { expect, it, mock, vi } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { lastDispatchOrigin, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { withEnv } from "./helpers";
import { modelFixture } from "./helpers/uai9";

function transportFixture(id: string, onAdmit: () => void) {
	const model = modelFixture({
		id,
		api: "openai-completions",
		provider: `test-${id}`,
		baseUrl: `https://${id}.invalid/v1`,
	});
	const send = mock(async () => new Response("retryable", { status: 429 }));
	const admit = mock(onAdmit);
	return { model, send, admit, fetch: transportFetch(model, send, admit) };
}

it("refuses a later attempt after closing the cost gate without recording a dispatch", async () => {
	let budget = 1;
	const { model, fetch, send } = transportFixture("cost-gate-attempt", () => {
		if (budget-- <= 0) throw new Error("cost cap reached");
	});
	await fetch("https://first.invalid/v1/chat/completions", { method: "POST" });
	await expect(fetch("https://second.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"cost cap reached",
	);
	expect(send).toHaveBeenCalledTimes(1);
	expect(lastDispatchOrigin(model)).toBe("https://first.invalid");
});

it.each(["init", "request"])("rejects an already-aborted %s signal before admission or dispatch", async source => {
	const { model, fetch, send, admit } = transportFixture(`aborted-${source}`, () => {});
	const url = `${model.baseUrl}/chat/completions`;
	const reason = new Error("caller cancelled");
	const signal = AbortSignal.abort(reason);
	const request = new Request(url, { method: "POST", signal });
	if (source === "request") {
		await expect(fetch(request)).rejects.toBe(reason);
		await expect(fetch(request, { signal: undefined })).rejects.toBe(reason);
	} else {
		await expect(fetch(url, { method: "POST", signal })).rejects.toBe(reason);
	}
	expect(send).not.toHaveBeenCalled();
	expect(admit).not.toHaveBeenCalled();
	expect(lastDispatchOrigin(model)).toBeUndefined();

	const live = new AbortController().signal;
	if (source === "request") {
		// An explicit init.signal replaces the Request's signal, even when null.
		await fetch(request, { signal: live });
		await fetch(request, { signal: null });
		expect(send).toHaveBeenCalledTimes(2);
	} else {
		await fetch(url, { method: "POST", signal: live });
		expect(send).toHaveBeenCalledTimes(1);
	}
});

function companyTransport() {
	const model = modelFixture({
		id: "chat",
		api: "anthropic-messages",
		provider: "company",
		baseUrl: "http://company.test",
	});
	const send = mock(async (_input: string | URL | Request, _init?: RequestInit) => new Response("ok"));
	return { send, fetch: transportFetch(model, send) };
}

it("preserves the caller's redirect policy for a custom provider named company in ordinary mode", async () => {
	await withEnv({ OMP_OFFLINE: undefined }, async () => {
		const { send, fetch } = companyTransport();
		const url = "https://company.test/v1/messages";
		await fetch(url, { method: "POST", redirect: "manual" });
		expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "manual" }));
	});
});

it("allows only the configured company origin without URL credentials or redirects in intranet mode", async () => {
	await withEnv({ OMP_OFFLINE: "1" }, async () => {
		const { send, fetch } = companyTransport();
		const url = "http://company.test/v1/messages";
		const response = await fetch(url, { method: "POST", redirect: "follow" });
		expect(await response.text()).toBe("ok");
		expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "error" }));

		for (const target of [
			new URL("http://company.test:8080/v1/messages"),
			new URL("https://company.test/v1/messages"),
			new URL("http://fixture@company.test/v1/messages"),
		]) {
			await expect(fetch(target, { method: "POST" })).rejects.toThrow("must stay on the configured origin");
		}
		expect(send).toHaveBeenCalledTimes(1);
	});
});

it.each(["openai-completions", "openai-responses"] as const)("reports the size of a rejected %s upload", async api => {
	vi.useFakeTimers();
	const observer = Promise.withResolvers<void>();
	try {
		const model = modelFixture({ id: "chat", api, provider: "test-size", baseUrl: "https://size.invalid/v1" });
		const onResponse = mock(async () => {
			vi.advanceTimersByTime(80);
			await observer.promise;
			throw new Error("observer failure");
		});
		let sentBytes = 0;
		const message = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "你好", timestamp: 1 }] },
			{
				apiKey: "test-key",
				requestBudget: { httpOnly: true },
				streamFirstEventTimeoutMs: 50,
				fetch: async (_input, init) => {
					sentBytes = Buffer.byteLength(String(init?.body));
					return new Response('{"error":{"message":"Too large"}}', {
						status: 413,
						headers: { "x-request-id": "rejected-upload" },
					});
				},
				onResponse,
			},
		).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("413 Too large");
		expect(sentBytes).toBeGreaterThan(0);
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 413,
				requestId: "rejected-upload",
				requestBody: { uploadBytes: sentBytes, originalBytes: sentBytes },
			}),
			model,
		);
	} finally {
		observer.resolve();
		vi.useRealTimers();
	}
});

it.each(["openai-completions", "openai-responses"] as const)(
	"does not report a discarded %s response when the retry is cancelled",
	async api => {
		const model = modelFixture({ id: "chat", api, provider: "test-size", baseUrl: "https://size.invalid/v1" });
		const controller = new AbortController();
		const send = mock(async () => new Response("retryable", { status: 503 }));
		const onResponse = mock(() => {});
		const message = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "Retry me", timestamp: 1 }] },
			{
				apiKey: "test-key",
				requestBudget: { httpOnly: true },
				maxHttpAttempts: 2,
				signal: controller.signal,
				fetch: send,
				onProviderRetry: () => controller.abort(),
				onResponse,
			},
		).result();
		expect(message.stopReason).toBe("aborted");
		expect(send).toHaveBeenCalledTimes(1);
		expect(onResponse).not.toHaveBeenCalled();
	},
);

it("Ascend chat preserves the caller's proxy like other OpenAI-compatible requests", async () => {
	const model = modelFixture({
		id: "chat",
		api: "openai-completions",
		provider: "ascend",
		baseUrl: "https://models.ascend.huawei.com/v1",
	});
	const send = mock(async (_input: string | URL | Request, _init?: RequestInit) => new Response("ok"));
	const url = `${model.baseUrl}/chat/completions`;
	const init = { method: "POST", proxy: "http://proxy.invalid:8080", redirect: "manual" } as const;
	await transportFetch(model, send)(url, init);
	expect(send).toHaveBeenCalledWith(url, expect.objectContaining(init));
});
