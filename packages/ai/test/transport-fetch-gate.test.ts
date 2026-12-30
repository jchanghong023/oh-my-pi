import { expect, it, mock } from "bun:test";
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
