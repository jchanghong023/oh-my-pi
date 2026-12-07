import { describe, expect, spyOn, test } from "bun:test";
import type { AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai/types";
import {
	CodeAgentTokenCache,
	getCodeAgentModels,
	readCodeAgentRegistryToken,
	streamCodeAgent,
} from "../../src/config/codeagent-provider";
import { restoreEnvValue } from "../helpers/settings-test-state";

const TOKEN_A = "synthetic-codeagent-token-a";
const TOKEN_B = "synthetic-codeagent-token-b";
const PRIVATE_BODY = "synthetic private upstream body";
const AUTH_ERROR = "CodeAgent authentication was rejected";
const GENERIC_ERROR = "CodeAgent request failed";

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

const SUCCESS_SSE = [
	`data: ${JSON.stringify({
		id: "fixture",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
	})}`,
	`data: ${JSON.stringify({
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
	})}`,
	"data: [DONE]",
	"",
].join("\n\n");

function codeAgentModel(): Model<"openai-completions"> {
	const model = getCodeAgentModels()[0];
	if (!model) throw new Error("Expected the bundled CodeAgent model");
	return model;
}

function successResponse(): Response {
	return new Response(SUCCESS_SSE, { headers: { "content-type": "text/event-stream" } });
}

type ErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

function errorEvent(events: AssistantMessageEvent[]): ErrorEvent {
	const event = events.find((event): event is ErrorEvent => event.type === "error");
	if (!event) throw new Error("Expected an error event");
	return event;
}

test("sends a CodeAgent image attachment as an image_url alongside the user's text", async () => {
	const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBD8AAAAASUVORK5CYII=";
	const question = "What is in this image?";
	let requestBody: unknown;
	const stream = streamCodeAgent(
		codeAgentModel(),
		{
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: question },
						{ type: "image", mimeType: "image/png", data: imageData },
					],
					timestamp: 0,
				},
			],
		},
		{
			fetch: async (_input, init) => {
				requestBody = JSON.parse(String(init?.body));
				return successResponse();
			},
		},
		new CodeAgentTokenCache(() => TOKEN_A),
	);

	expect((await stream.result()).stopReason).toBe("stop");
	expect(requestBody).toMatchObject({
		model: "deepseek-v4.1-flash-1017",
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: question },
					{ type: "image_url", image_url: { url: `data:image/png;base64,${imageData}` } },
				],
			},
		],
	});
});

describe("CodeAgent credentials", () => {
	test.skipIf(process.platform !== "win32")(
		"fork regression: CodeAgent reads the current user's registry rather than an inherited token",
		() => {
			const previousOffline = process.env.OMP_OFFLINE;
			const envKey = "JCH_CODEAGENT3_X_AUTH_TOKEN";
			const previousToken = process.env[envKey];
			const registry = spyOn(Bun, "spawnSync");
			try {
				restoreEnvValue("OMP_OFFLINE", undefined);
				restoreEnvValue(envKey, "untrusted-inherited-token");
				registry.mockReturnValue({
					stdout: Buffer.from(`\r\nHKEY_CURRENT_USER\\Environment\r\n    ${envKey}    REG_SZ    ${TOKEN_A}\r\n`),
					exitCode: 0,
					success: true,
				} as unknown as Bun.SyncSubprocess<"pipe", "pipe">);
				expect(readCodeAgentRegistryToken()).toBe(TOKEN_A);
				expect(registry).toHaveBeenLastCalledWith(
					["reg.exe", "query", "HKCU\\Environment", "/v", envKey],
					expect.anything(),
				);

				registry.mockReturnValue({
					stdout: Buffer.alloc(0),
					exitCode: 1,
					success: false,
				} as unknown as Bun.SyncSubprocess<"pipe", "pipe">);
				expect(readCodeAgentRegistryToken()).toBeUndefined();
			} finally {
				registry.mockRestore();
				restoreEnvValue(envKey, previousToken);
				restoreEnvValue("OMP_OFFLINE", previousOffline);
			}
		},
	);

	test("auth rejection reports a safe error, refreshes once and never replays", async () => {
		let reads = 0;
		const tokens: (string | null)[] = [];
		const cache = new CodeAgentTokenCache(() => (++reads === 1 ? TOKEN_A : TOKEN_B));
		let requests = 0;
		const stream = streamCodeAgent(
			codeAgentModel(),
			context,
			{
				fetch: async (_input, init) => {
					requests++;
					tokens.push(new Headers(init?.headers).get("x-auth-token"));
					return new Response(`${PRIVATE_BODY} ${TOKEN_A}`, { status: 401 });
				},
			},
			cache,
		);
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();

		expect(requests).toBe(1);
		expect(reads).toBe(2);
		expect(tokens).toEqual([TOKEN_A]);
		expect(cache.token).toBe(TOKEN_B);
		const authEvent = errorEvent(events);
		expect(authEvent.error.errorMessage).toBe(AUTH_ERROR);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(AUTH_ERROR);
		const surfaced = `${authEvent.error.errorMessage}\n${result.errorMessage}`;
		expect(surfaced).not.toContain(TOKEN_A);
		expect(surfaced).not.toContain(TOKEN_B);
		expect(surfaced).not.toContain(PRIVATE_BODY);

		const nextTokens: (string | null)[] = [];
		const next = await streamCodeAgent(
			codeAgentModel(),
			context,
			{
				fetch: async (_input, init) => {
					nextTokens.push(new Headers(init?.headers).get("x-auth-token"));
					return successResponse();
				},
			},
			cache,
		).result();

		expect(next.stopReason).toBe("stop");
		expect(nextTokens).toEqual([TOKEN_B]);
		expect(reads).toBe(2);
	});

	test("non-auth errors keep the generic safe message without refreshing", async () => {
		let reads = 0;
		const cache = new CodeAgentTokenCache(() => {
			reads++;
			return TOKEN_A;
		});
		const stream = streamCodeAgent(
			codeAgentModel(),
			context,
			{ fetch: async () => new Response(`${PRIVATE_BODY} ${TOKEN_A}`, { status: 500 }) },
			cache,
		);
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();

		expect(reads).toBe(1);
		expect(errorEvent(events).error.errorMessage).toBe(GENERIC_ERROR);
		expect(result.errorMessage).toBe(GENERIC_ERROR);
		expect(result.errorMessage).not.toContain(TOKEN_A);
		expect(result.errorMessage).not.toContain(PRIVATE_BODY);
	});
});
