import { expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const model = getBundledModel<"openai-completions">("codeagent", "deepseek-v4.1-flash-1017");

test.each([
	{ name: "alternate details only", completionDetails: undefined, reasoningTokens: 4 },
	{ name: "both details fields", completionDetails: { reasoning_tokens: 2 }, reasoningTokens: 2 },
	{ name: "explicit zero in primary details", completionDetails: { reasoning_tokens: 0 }, reasoningTokens: undefined },
])("CodeAgent accounts for streamed reasoning with $name", async ({ completionDetails, reasoningTokens }) => {
	const usage = {
		prompt_tokens: 10,
		completion_tokens: 6,
		total_tokens: 16,
		completion_tokens_details: completionDetails,
		output_tokens_details: { reasoning_tokens: 4 },
	};
	const result = await streamOpenAICompletions(
		model,
		{ messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
		{
			apiKey: "test-account",
			fetch: async () =>
				new Response(
					[
						'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Checked","content":"Done"},"finish_reason":"stop"}]}',
						`data: ${JSON.stringify({ choices: [], usage })}`,
						"data: [DONE]\n",
					].join("\n\n"),
					{ headers: { "content-type": "text/event-stream" } },
				),
		},
	).result();

	expect(result.stopReason).toBe("stop");
	expect(result.usage.reasoningTokens).toBe(reasoningTokens);
	expect(result.usage).toMatchObject({ input: 10, output: 6, totalTokens: 16 });
});
