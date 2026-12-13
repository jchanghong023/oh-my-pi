import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessageEvent, Context, Model, RawSseEvent } from "@oh-my-pi/pi-ai/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	CodeAgentTokenCache,
	getCodeAgentModels,
	readCodeAgentRegistryToken,
	streamCodeAgent,
} from "../../src/config/codeagent-provider";
import { windowsSystemDirectory } from "../../src/utils/windows-system-program";
import { restoreEnvValue } from "../helpers/settings-test-state";

const TOKEN_A = "synthetic-codeagent-token-a";
const TOKEN_B = "synthetic-codeagent-token-b";
const PRIVATE_BODY = "synthetic private upstream body";
const AUTH_ERROR = "CodeAgent authentication was rejected";
const GENERIC_ERROR = "CodeAgent request failed";

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

const successSse = (usage?: object): string =>
	[
		`data: ${JSON.stringify({
			id: "fixture",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
		})}`,
		`data: ${JSON.stringify({
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage,
		})}`,
		"data: [DONE]",
		"",
	].join("\n\n");

function codeAgentModel(): Model<"openai-completions"> {
	const model = getCodeAgentModels()[0];
	if (!model) throw new Error("Expected the bundled CodeAgent model");
	return model;
}

function successResponse(usage?: object): Response {
	return new Response(successSse(usage), { headers: { "content-type": "text/event-stream" } });
}

type ErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

function errorEvent(events: AssistantMessageEvent[]): ErrorEvent {
	const event = events.find((event): event is ErrorEvent => event.type === "error");
	if (!event) throw new Error("Expected an error event");
	return event;
}

test("CodeAgent sends the configured output cap and records streamed reasoning usage", async () => {
	const requests: Record<string, unknown>[] = [];
	const cache = new CodeAgentTokenCache(() => TOKEN_A);
	const fetchResponse: NonNullable<OpenAICompletionsOptions["fetch"]> = async (_input, init) => {
		requests.push(JSON.parse(String(init?.body)));
		return successResponse({
			prompt_tokens: 11240,
			completion_tokens: 41,
			total_tokens: 11281,
			prompt_tokens_details: { cached_tokens: 11136 },
			output_tokens_details: { reasoning_tokens: 30 },
		});
	};
	const model = codeAgentModel();
	const result = await streamCodeAgent(model, context, { fetch: fetchResponse }, cache).result();

	expect(result.stopReason).toBe("stop");
	expect(result.usage).toMatchObject({ output: 41, totalTokens: 11281, reasoningTokens: 30 });
	expect(requests[0]).toMatchObject({ max_tokens: 49152, tool_stream: true });
	expect(requests[0]).not.toHaveProperty("max_completion_tokens");

	await streamCodeAgent(
		model,
		context,
		{ fetch: fetchResponse, maxTokens: 8, disableReasoning: true },
		cache,
	).result();
	expect(requests[1]).toMatchObject({ max_tokens: 8, thinking: { type: "disabled" } });
});

test("CodeAgent forwards raw thinking frames to request diagnostics", async () => {
	const events: RawSseEvent[] = [];
	const thinking = JSON.stringify({
		id: "fixture",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { reasoning_content: "checking the request" }, finish_reason: null }],
	});
	const result = await streamCodeAgent(
		codeAgentModel(),
		context,
		{
			fetch: async () =>
				new Response(`data: ${thinking}\n\n${successSse()}`, {
					headers: { "content-type": "text/event-stream" },
				}),
			onSseEvent: event => events.push(event),
		},
		new CodeAgentTokenCache(() => TOKEN_A),
	).result();

	expect(result.content).toContainEqual(
		expect.objectContaining({ type: "thinking", thinking: "checking the request" }),
	);
	expect(events[0]).toMatchObject({ event: "chat.completion.chunk", data: thinking });
});

test.each([
	[200, "stop", successSse(), "text/event-stream"],
	[401, "error", PRIVATE_BODY, "text/plain"],
] as const)(
	"CodeAgent request debug captures the HTTP %i response through the provider adapter",
	async (status, reason, body, contentType) => {
		const model = { ...codeAgentModel(), baseUrl: "https://codeagent.test/v1" };
		const previousHooks = getProviderHooks(model.provider);
		const previousDebug = Bun.env.PI_REQ_DEBUG;
		const previousCwd = process.cwd();
		const dir = await TempDir.create("codeagent-request-debug-");
		try {
			process.chdir(dir.path());
			restoreEnvValue("PI_REQ_DEBUG", "1");
			// Use the public dispatcher to supply the shared transport to the actual
			// adapter, while substituting the registry-backed credential cache.
			const cache = new CodeAgentTokenCache(() => TOKEN_A);
			setProviderHooks(model.provider, {
				stream: (_model, ctx, options) => streamCodeAgent(model, ctx, options, cache),
			});
			const result = await stream(model, context, {
				fetch: async () => new Response(body, { status, headers: { "content-type": contentType } }),
			}).result();
			expect(result.stopReason).toBe(reason);
			if (status === 401) expect(result.errorMessage).toBe(AUTH_ERROR);

			const files = await fs.promises.readdir(dir.path());
			const dumps = files.filter(name => /^rr-session-\d+\.json$/.test(name));
			expect(dumps).toHaveLength(1);
			const requestName = dumps[0]!;
			const request = await Bun.file(dir.join(requestName)).json();
			expect(request).toMatchObject({
				url: `${model.baseUrl}/chat/completions`,
				method: "POST",
				headers: { "x-auth-token": "[redacted]" },
				body: { model: model.id, messages: [{ role: "user", content: "hello" }] },
			});
			const response = await Bun.file(dir.join(requestName.replace(/\.json$/, ".res.log"))).text();
			const separator = response.indexOf("\r\n\r\n");
			expect(response.slice(0, separator)).toMatch(new RegExp(`^HTTP ${status}\\b`));
			expect(response.slice(separator + 4)).toBe(body);
		} finally {
			process.chdir(previousCwd);
			restoreEnvValue("PI_REQ_DEBUG", previousDebug);
			setProviderHooks(model.provider, previousHooks);
			await dir.remove();
		}
	},
);

describe("CodeAgent credentials", () => {
	test.skipIf(process.platform !== "win32")(
		"fork regression: CodeAgent reads the current user's registry rather than an inherited token",
		() => {
			const previousOffline = process.env.OMP_OFFLINE;
			const envKey = "JCH_CODEAGENT3_X_AUTH_TOKEN";
			const injectedSystemRoot = "Z:\\InjectedFakeWindows\\System32";
			const previousSystemRoot = process.env.SystemRoot;
			const previousSystemRootUpper = process.env.SYSTEMROOT;
			const previousToken = process.env[envKey];
			const registry = spyOn(Bun, "spawnSync");
			const systemDir = windowsSystemDirectory();
			const expectedReg = path.win32.join(systemDir, "reg.exe");
			expect(path.win32.isAbsolute(systemDir)).toBe(true);
			expect(path.win32.basename(systemDir).toLowerCase()).toBe("system32");
			expect(systemDir.toLowerCase()).not.toContain("injectedfakewindows");
			expect(fs.existsSync(expectedReg)).toBe(true);
			try {
				restoreEnvValue("OMP_OFFLINE", undefined);
				restoreEnvValue(envKey, "untrusted-inherited-token");
				// Simulate the dotenv injection path in pi-utils/env.ts: neither
				// spelling of SystemRoot may steer the trusted program path.
				restoreEnvValue("SystemRoot", injectedSystemRoot);
				restoreEnvValue("SYSTEMROOT", injectedSystemRoot);
				expect(windowsSystemDirectory()).toBe(systemDir);
				registry.mockReturnValue({
					stdout: Buffer.from(`\r\nHKEY_CURRENT_USER\\Environment\r\n    ${envKey}    REG_SZ    ${TOKEN_A}\r\n`),
					exitCode: 0,
					success: true,
				} as unknown as Bun.SyncSubprocess<"pipe", "pipe">);
				expect(readCodeAgentRegistryToken()).toBe(TOKEN_A);
				expect(registry).toHaveBeenLastCalledWith(
					[expectedReg, "query", "HKCU\\Environment", "/v", envKey],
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
				restoreEnvValue("SystemRoot", previousSystemRoot);
				restoreEnvValue("SYSTEMROOT", previousSystemRootUpper);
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

	test("abort-and-retry stalls the transport and settles with a retryable stall error", async () => {
		const cache = new CodeAgentTokenCache(() => TOKEN_A);
		const stall = new AbortController();
		const dispatched = Promise.withResolvers<void>();
		let requestSignal: AbortSignal | null | undefined;
		let requests = 0;
		const stream = streamCodeAgent(
			codeAgentModel(),
			context,
			{
				stallSignal: stall.signal,
				fetch: async (_input, init) => {
					requests++;
					requestSignal = init?.signal;
					return await new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener(
							"abort",
							() => reject(new DOMException("The operation was aborted.", "AbortError")),
							{ once: true },
						);
						dispatched.resolve();
					});
				},
			},
			cache,
		);
		await dispatched.promise;
		stall.abort();
		const result = await stream.result();

		expect(requests).toBe(1);
		expect(requestSignal?.aborted).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(AIError.retriable(result.errorId ?? 0)).toBe(true);
		expect(result.errorMessage).toBe("Provider stream stalled while waiting for the next event");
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
