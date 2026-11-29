import { describe, expect, test } from "bun:test";
import type { AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai/types";
import { CodeAgentTokenCache, getCodeAgentModels, streamCodeAgent } from "../../src/config/codeagent-provider";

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

describe("CodeAgent credentials", () => {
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
