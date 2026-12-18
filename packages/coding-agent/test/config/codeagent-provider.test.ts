import { expect, mock, test } from "bun:test";
import { AuthStorage, Effort, type Context, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";

const PROVIDER = "codeagent-local";
const MODEL_ID = "deepseek-v4.1-flash-1017";
const ACCOUNT = "001Ab-example";

test("CodeAgent saves a trimmed employee ID without calling the service", async () => {
	using dir = TempDir.createSync("codeagent-login-");
	const auth = await AuthStorage.create(":memory:");
	try {
		const registry = new ModelRegistry(auth, dir.join("models.yml"), { settings: Settings.isolated() });
		const providers = new Set([PROVIDER]);
		expect(registry.getAvailableForProviders(providers)).toEqual([]);
		expect(registry.find("codeagent", MODEL_ID)).toBeUndefined();
		const fetch = mock(async () => {
			throw new Error("Login must not make a network request");
		});
		const login = (answer: string) =>
			auth.oauth.login(PROVIDER, { onAuth: () => {}, onPrompt: async () => answer, fetch });

		await login(`  ${ACCOUNT}  `);
		await expect(login("   ")).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
		await registry.refreshProvider(PROVIDER, "online");
		const available = registry.getAvailableForProviders(providers);
		expect(available.map(model => model.id)).toEqual([MODEL_ID]);
		expect(
			await registry.getApiKeyWithCredentialForProvider(PROVIDER, undefined, { modelId: MODEL_ID }),
		).toMatchObject({
			apiKey: ACCOUNT,
		});
	} finally {
		auth.close();
	}
});

test("CodeAgent uses standard Bearer and Chat Completions fields, including thinking and tool history", async () => {
	const model = getBundledModel(PROVIDER, MODEL_ID);
	const context: Context = {
		systemPrompt: ["Read the file."],
		messages: [
			{ role: "user", content: "Read the instructions", timestamp: 0 },
			{
				role: "assistant",
				provider: PROVIDER,
				api: "openai-completions",
				model: MODEL_ID,
				content: [
					{ type: "thinking", thinking: "Read the project instructions first." },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } },
				],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read_file",
				content: [{ type: "text", text: "File contents" }],
				isError: false,
				timestamp: 2,
			},
		],
	};
	const requests: Record<string, unknown>[] = [];
	const fetch: FetchImpl = async (input, init) => {
		expect(String(input)).toBe("http://10.242.201.214:8317/v1/chat/completions");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${ACCOUNT}`);
		expect(headers.has("x-auth-token")).toBe(false);
		requests.push(JSON.parse(String(init?.body)));
		return new Response(
			[
				'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Checked","content":"Done"},"finish_reason":null}]}',
				'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
				'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}',
				"data: [DONE]\n",
			].join("\n\n"),
			{ headers: { "content-type": "text/event-stream" } },
		);
	};

	for (const reasoning of [Effort.Low, Effort.High, Effort.Max, undefined]) {
		const result = await streamSimple(model, context, {
			apiKey: ACCOUNT,
			fetch,
			reasoning,
			disableReasoning: reasoning === undefined,
			minP: 0.2,
			stopSequences: ["stop"],
		}).result();
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Done" }));
		expect(result.content).toContainEqual(expect.objectContaining({ type: "thinking", thinking: "Checked" }));
		expect(result.usage.totalTokens).toBe(13);
	}
	const [low, high, max, off] = requests;
	expect([low?.reasoning_effort, high?.reasoning_effort, max?.reasoning_effort]).toEqual(["low", "high", "max"]);
	expect(off).toMatchObject({ thinking: { type: "disabled" } });
	expect(off).not.toHaveProperty("reasoning_effort");
	expect(high).toMatchObject({
		model: MODEL_ID,
		max_tokens: 49152,
		stream_options: { include_usage: true },
		messages: [
			{ role: "system" },
			{ role: "user" },
			{
				role: "assistant",
				reasoning_content: "Read the project instructions first.",
				tool_calls: [{ id: "call_1" }],
			},
			{ role: "tool", tool_call_id: "call_1" },
		],
	});
	for (const forbidden of ["tool_stream", "store", "min_p", "stop", "prompt_cache_key", "max_completion_tokens"]) {
		expect(high).not.toHaveProperty(forbidden);
	}
});
