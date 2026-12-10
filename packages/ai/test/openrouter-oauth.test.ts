import { describe, expect, it } from "bun:test";
import { captureFetch, expectBearerProbe, loginWith } from "./helpers/uai9";

const KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";
const REGISTERED_PORT = 54549;

describe("OpenRouter OAuth flow", () => {
	it("builds a stateless authorize URL whose challenge binds the exchanged verifier", async () => {
		let authUrl = "";
		const progress: string[] = [];
		const { fetch, requests } = captureFetch(() => Response.json({ key: "sk-or-v1-minted" }));
		const credentials = await loginWith("openrouter", {
			onAuth: info => {
				authUrl = info.url;
			},
			onProgress: message => progress.push(message),
			onManualCodeInput: async () => "auth-code-123",
			fetch,
		});

		const parsed = new URL(authUrl);
		expect(parsed.origin + parsed.pathname).toBe("https://openrouter.ai/auth");
		const callback = new URL(parsed.searchParams.get("callback_url") ?? "");
		expect(callback.origin).toStartWith("http://localhost:");
		expect(callback.pathname).toBe("/callback");
		// The registered port wins when bindable; otherwise the callback flow reports the
		// fallback via onProgress (see callback-server-dual-stack.test.ts) and uses a random port.
		if (!progress.some(message => message.includes("unavailable"))) {
			expect(callback.port).toBe(String(REGISTERED_PORT));
		} else {
			const port = Number(callback.port);
			expect(Number.isInteger(port)).toBe(true);
			expect(port).toBeGreaterThan(0);
			expect(port).toBeLessThanOrEqual(65535);
			expect(callback.port).not.toBe(String(REGISTERED_PORT));
		}
		expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
		expect(parsed.searchParams.has("state")).toBe(false);
		expect(credentials).toBe("sk-or-v1-minted");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe(KEY_EXCHANGE_URL);
		expect(requests[0]?.method).toBe("POST");
		const body = requests[0]?.body as { code: string; code_challenge_method: string; code_verifier: string };
		expect(body?.code).toBe("auth-code-123");
		expect(body?.code_challenge_method).toBe("S256");
		const verifier = body.code_verifier;
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
		expect(parsed.searchParams.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
	});

	it("validates pasted sk-or- input via /auth/key and skips the exchange", async () => {
		const key = "sk-or-v1-pasted";
		const { fetch, requests } = captureFetch(() => Response.json({ data: {} }));
		const credentials = await loginWith("openrouter", { onAuth() {}, onManualCodeInput: async () => key, fetch });
		expect(credentials).toBe(key);
		expectBearerProbe(requests, "https://openrouter.ai/api/v1/auth/key", key);
	});

	it.each([
		["bad-code", 403],
		["sk-or-v1-revoked", 401],
	] as const)("surfaces upstream %s login failures (HTTP %s)", async (value, status) => {
		await expect(
			loginWith("openrouter", {
				onAuth() {},
				onManualCodeInput: async () => value,
				fetch: async () => new Response("upstream rejected login", { status }),
			}),
		).rejects.toThrow(String(status));
	});
});
