import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { type AuthGatewayClient, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import * as oauth from "@oh-my-pi/pi-ai/registry/oauth";
import { providerBaseUrl } from "@oh-my-pi/pi-catalog/compat/providers";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { type Gateway, type GatewayOptions, GW_HEADERS, startGateway } from "./helpers/tai7";

const REQUEST = {
	model: "whiskers-latest",
	state: { task: "find the bug" },
	source: "bash",
	items: ["ok", "FAIL: boom"],
	questions: { q: { probe: "The failing line is: `" } },
	thinking: "low",
};
const REPLY = { answers: { q: { scores: [0.1, 0.9] } }, usage: { input_tokens: 42 } };

const PUBLIC_SPOTLIGHT_URL = `${providerBaseUrl("stencil")}/v1/spotlight`;
const CLIENT_TOKEN = "client-token";
const client = (models?: string[]): AuthGatewayClient => ({
	name: "ci",
	tokenSha256: hashAuthGatewayToken(CLIENT_TOKEN),
	...(models && { models }),
});

describe("auth-gateway /v1/spotlight", () => {
	let gw: Gateway | undefined;
	let previousCloudKey: string | undefined;
	let previousCloudUrl: string | undefined;
	beforeEach(() => {
		previousCloudKey = Bun.env.STENCIL_CLOUD_API_KEY;
		previousCloudUrl = Bun.env.STENCIL_CLOUD_URL;
		Bun.env.STENCIL_CLOUD_API_KEY = "cloud-key";
		delete Bun.env.STENCIL_CLOUD_URL;
	});
	afterEach(async () => {
		await gw?.close();
		gw = undefined;
		if (previousCloudKey === undefined) delete Bun.env.STENCIL_CLOUD_API_KEY;
		else Bun.env.STENCIL_CLOUD_API_KEY = previousCloudKey;
		if (previousCloudUrl === undefined) delete Bun.env.STENCIL_CLOUD_URL;
		else Bun.env.STENCIL_CLOUD_URL = previousCloudUrl;
	});
	const boot = async (options: GatewayOptions = {}) => {
		gw = await startGateway({
			keys: { stencil: "private-gateway-key" },
			upstream: () =>
				Response.json(REPLY, { headers: { "stencil-cost-usd": "0.0007", "x-request-id": "cloud-req-1" } }),
			...options,
		});
		return gw;
	};
	const asClient = (harness: Gateway, token: string) =>
		fetch(`${harness.url}/v1/spotlight`, {
			method: "POST",
			headers: { ...GW_HEADERS, Authorization: `Bearer ${token}` },
			body: JSON.stringify(REQUEST),
		});

	it("forwards to Stencil Cloud with its dedicated key, not a generic or inbound gateway key", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(REPLY);
		expect(response.headers.get("stencil-cost-usd")).toBe("0.0007");
		expect(response.headers.get("x-request-id")).toBe("cloud-req-1");
		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0]).toMatchObject({
			url: PUBLIC_SPOTLIGHT_URL,
			method: "POST",
			json: REQUEST,
			auth: "Bearer cloud-key",
		});
	});

	it("requires an explicit key for a private deployment and ignores the client-side Spotlight URL", async () => {
		await withEnv(
			{ STENCIL_CLOUD_URL: "https://private.example.test/v1/", STENCIL_API_KEY: undefined, OMP_OFFLINE: "1" },
			async () => {
				const harness = await boot({
					keys: {},
					upstream: call => (call.method === "GET" ? new Response(null, { status: 204 }) : Response.json(REPLY)),
				});
				await withEnv({ STENCIL_SPOTLIGHT_URL: `${harness.url}/v1/spotlight` }, async () => {
					expect((await harness.get("/v1/spotlight")).status).toBe(401);
					expect((await harness.post("/v1/spotlight", REQUEST)).status).toBe(401);
					expect(harness.calls).toHaveLength(0);
					await withEnv({ STENCIL_API_KEY: "deployment-key" }, async () => {
						expect((await harness.get("/v1/spotlight")).status).toBe(204);
						expect((await harness.post("/v1/spotlight", REQUEST)).status).toBe(200);
					});
					expect(harness.calls).toMatchObject([
						{ url: "https://private.example.test/v1/spotlight", auth: "Bearer deployment-key", method: "GET" },
						{ url: "https://private.example.test/v1/spotlight", auth: "Bearer deployment-key", method: "POST" },
					]);
				});
			},
		);
	});

	it("checks access under the stencil credential without forwarding a ranking body", async () => {
		const harness = await boot({ upstream: () => new Response(null, { status: 204 }) });
		const response = await harness.get("/v1/spotlight");

		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(harness.calls).toHaveLength(1);
		const [call] = harness.calls;
		expect(call).toMatchObject({
			url: PUBLIC_SPOTLIGHT_URL,
			method: "GET",
			auth: "Bearer cloud-key",
			init: { redirect: "error", tls: { rejectUnauthorized: true } },
		});
		expect(call.init?.body).toBeUndefined();
	});

	it("does not check Cloud access for a client scoped away from the stencil provider", async () => {
		const harness = await boot({ clients: [client(["mock/granted"])] });
		const response = await harness.get("/v1/spotlight", { Authorization: `Bearer ${CLIENT_TOKEN}` });
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ error: "forbidden" });
		expect(harness.calls).toHaveLength(0);
	});

	it("names the client and session behind the gateway to Cloud, else the gateway itself", async () => {
		const harness = await boot();
		await harness.post("/v1/spotlight", REQUEST, {
			"X-Stencil-Client": "tern/2.1.0 (darwin-arm64)",
			"X-Session-ID": "session-1",
		});
		await harness.post("/v1/spotlight", REQUEST);
		await harness.post("/v1/spotlight", REQUEST, { "X-Stencil-Client": "", "X-Session-ID": "" });

		expect(harness.calls.map(call => call.headers.get("x-stencil-client"))).toEqual([
			"tern/2.1.0 (darwin-arm64)",
			CLIENT_IDENTITY,
			CLIENT_IDENTITY,
		]);
		expect(harness.calls.map(call => call.headers.get("x-session-id"))).toEqual(["session-1", null, null]);
	});

	it("relays Cloud's refusal with its status, error code and backoff hint", async () => {
		const harness = await boot({
			upstream: () =>
				Response.json(
					{ error: "waitlisted", message: "Stencil Cloud is invite only" },
					{ status: 403, headers: { "retry-after": "30" } },
				),
		});
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(403);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(await response.json()).toEqual({ error: "waitlisted", message: "Stencil Cloud is invite only" });
	});

	it("answers 401 without calling Cloud when only a generic Stencil override is configured", async () => {
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({
			error: "authentication_error",
			message: "No credential available for provider stencil",
		});
		expect(harness.calls).toHaveLength(0);
	});

	it("answers 502 in Cloud's envelope when Cloud cannot be reached", async () => {
		const harness = await boot({
			upstream: () => {
				throw new TypeError("fetch failed");
			},
		});
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: "bad_gateway", message: "Stencil Cloud is unreachable" });
	});

	it.each(["identity", "gzip", "zstd"])(
		"relays a 1.3 MB %s request without altering bytes or coding",
		async encoding => {
			const harness = await boot();
			const data = { ...REQUEST, items: ["🔭星".repeat(190_000)] };
			const plain = Buffer.from(JSON.stringify(data));
			const body =
				encoding === "gzip" ? Bun.gzipSync(plain) : encoding === "zstd" ? await Bun.zstdCompress(plain) : plain;
			const response = await fetch(`${harness.url}/v1/spotlight`, {
				method: "POST",
				headers: { ...GW_HEADERS, "content-encoding": encoding },
				body,
			});
			expect(response.status).toBe(200);
			const [call] = harness.calls;
			expect(call.headers.get("content-encoding")).toBe(encoding);
			expect(Buffer.compare(call.init?.body as Uint8Array, body)).toBe(0);
			expect(call.json).toEqual(data);
		},
	);

	it.each(["br", "gzip, identity"])("refuses unsupported Content-Encoding %s without forwarding", async encoding => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST, { "content-encoding": encoding });
		expect(response.status).toBe(415);
		expect(harness.calls).toHaveLength(0);
	});

	it("accepts exactly 32 MiB and refuses one extra byte without forwarding", async () => {
		const harness = await boot();
		const url = `${harness.url}/v1/spotlight`;
		const body = JSON.stringify(REQUEST).padEnd(32 * 1024 * 1024);
		expect((await fetch(url, { method: "POST", headers: GW_HEADERS, body })).status).toBe(200);
		const response = await fetch(url, { method: "POST", headers: GW_HEADERS, body: `${body} ` });
		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({ error: "payload_too_large" });
		expect(harness.calls).toHaveLength(1);
	});

	it("serves a scoped client granted the whole stencil provider, and refuses one limited to other models", async () => {
		const granted = await boot({ clients: [client(["stencil/*"])] });
		const ok = await asClient(granted, CLIENT_TOKEN);
		expect(ok.status).toBe(200);
		expect(granted.calls[0]?.auth).toBe("Bearer cloud-key");
		await granted.close();

		const limited = await boot({ clients: [client(["mock/granted"])] });
		const refused = await asClient(limited, CLIENT_TOKEN);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ error: "forbidden", message: "Client ci may not use Spotlight" });
		expect(limited.calls).toHaveLength(0);
	});

	it("does not let an account-bound client fall back to the gateway's shared Cloud key", async () => {
		const harness = await boot({
			clients: [{ ...client(["stencil/*"]), accounts: { stencil: ["email:allowed@example.test"] } }],
		});
		const response = await asClient(harness, CLIENT_TOKEN);
		expect(response.status).toBe(401);
		expect(harness.calls).toHaveLength(0);
	});

	it.each(["GET", "POST"])("blocks a public Spotlight %s under OMP_OFFLINE before forwarding", async method => {
		await withEnv({ OMP_OFFLINE: "1" }, async () => {
			const harness = await boot();
			const response =
				method === "GET" ? await harness.get("/v1/spotlight") : await harness.post("/v1/spotlight", REQUEST);

			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({
				error: "authentication_error",
				message: "No credential available for provider stencil",
			});
			expect(harness.calls).toHaveLength(0);
		});
	});

	it("walks every OAuth candidate to the first Stencil Cloud login, skipping a private-issuer login", async () => {
		await withEnv(
			{
				OMP_OFFLINE: undefined,
				STENCIL_AUTH_URL: undefined,
				STENCIL_CLOUD_API_KEY: undefined,
				STENCIL_API_KEY: undefined,
			},
			async () => {
				const harness = await boot({ keys: {} });
				const jwt = (issuer: string) =>
					`fixture.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.${crypto.randomUUID()}`;
				const privateAccess = jwt("https://issuer.example.test");
				const cloudAccess = jwt("https://auth.stencil.so");
				await harness.storage.credentials.set(
					"stencil",
					(
						[
							["spotlight-private", privateAccess],
							["spotlight-cloud", cloudAccess],
						] as const
					).map(([accountId, access]) => ({
						type: "oauth",
						accountId,
						access,
						refresh: crypto.randomUUID(),
						// The unrelated private login is already expired: resolving it would
						// refresh — and on a definitive failure, soft-disable — that row.
						expires: access === privateAccess ? Date.now() - 60_000 : Date.now() + 3_600_000,
					})),
				);

				const refresh = spyOn(oauth, "refreshOAuthToken").mockRejectedValue(
					new Error("invalid_grant: unrelated private-issuer login must not be refreshed"),
				);
				let response: Response;
				try {
					response = await harness.post("/v1/spotlight", REQUEST);
					expect(refresh).not.toHaveBeenCalled();
				} finally {
					refresh.mockRestore();
				}

				expect(response.status).toBe(200);
				expect(harness.calls).toHaveLength(1);
				expect(harness.calls[0]?.auth).toBe(`Bearer ${cloudAccess}`);
				// The private-issuer row is untouched: still stored, not soft-disabled.
				const remaining = harness.storage.credentials.list("stencil").map(entry => entry.credential);
				expect(remaining).toHaveLength(2);
				expect(
					remaining.some(
						credential =>
							credential.type === "oauth" &&
							credential.accountId === "spotlight-private" &&
							credential.access === privateAccess,
					),
				).toBe(true);
			},
		);
	});

	it.each([
		{ issuer: "https://auth.stencil.so", runtimeKey: false, status: 200 },
		{ issuer: "https://auth.stencil.so", runtimeKey: true, status: 200 },
		{ issuer: "https://issuer.example.test", runtimeKey: true, status: 401 },
	])(
		"serves an account-bound client with OAuth from $issuer only if it is Stencil Cloud (runtime key: $runtimeKey)",
		async ({ issuer, runtimeKey, status }) => {
			await withEnv(
				{
					STENCIL_AUTH_URL: undefined,
					STENCIL_CLOUD_API_KEY: undefined,
					STENCIL_API_KEY: crypto.randomUUID(),
					NODE_TLS_REJECT_UNAUTHORIZED: "0",
				},
				async () => {
					const accountId = "spotlight-fixture";
					const harness = await boot({
						keys: runtimeKey ? { stencil: "private-gateway-key" } : {},
						clients: [{ ...client(["stencil/*"]), accounts: { stencil: [`account:${accountId}`] } }],
					});
					const payload = Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url");
					const access = `fixture.${payload}.${crypto.randomUUID()}`;
					await harness.storage.credentials.set("stencil", [
						{ type: "oauth", accountId, access, refresh: crypto.randomUUID(), expires: Date.now() + 3_600_000 },
						{
							type: "oauth",
							accountId: "outside-client-scope",
							access: "expired-access",
							refresh: "expired-refresh",
							expires: Date.now() - 60_000,
						},
					]);

					const refresh = spyOn(oauth, "refreshOAuthToken").mockRejectedValue(
						new Error("Unexpected OAuth refresh"),
					);
					let response: Response;
					try {
						response = await asClient(harness, CLIENT_TOKEN);
						expect(refresh).not.toHaveBeenCalled();
					} finally {
						refresh.mockRestore();
					}
					expect(response.status).toBe(status);
					if (status === 200) {
						expect(harness.calls).toMatchObject([
							{
								url: PUBLIC_SPOTLIGHT_URL,
								auth: `Bearer ${access}`,
								init: { redirect: "error", tls: { rejectUnauthorized: true } },
							},
						]);
					} else {
						expect(harness.calls).toHaveLength(0);
					}
				},
			);
		},
	);
});
