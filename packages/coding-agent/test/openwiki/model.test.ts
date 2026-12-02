import { expect, it, spyOn } from "bun:test";
import { OfflineOpenWikiChatModel } from "@oh-my-pi/pi-coding-agent/openwiki/model";
import { asGlobalFetch } from "../helpers/fetch-mock";

it("finishes a tool-bound streamed offline invocation without fetching a tokenizer", async () => {
	const outbound = spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	try {
		const model = new OfflineOpenWikiChatModel({
			model: "fixture/local-chat",
			apiKey: "fixture",
			streaming: true,
			maxRetries: 0,
			configuration: {
				baseURL: "http://127.0.0.1/v1",
				fetch: async (_url, request) => {
					const body = JSON.parse(String(request?.body));
					expect(body.tools).toMatchObject([{ type: "function", function: { name: "submit_plan" } }]);
					const chunks = [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: "本地结果",
								tool_calls: [
									{
										index: 0,
										id: "plan",
										type: "function",
										function: { name: "submit_plan", arguments: "{}" },
									},
								],
							},
							finish_reason: null,
						},
						{ index: 0, delta: {}, finish_reason: "tool_calls" },
					];
					const events = chunks.map(
						choice =>
							`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", choices: [choice] })}\n\n`,
					);
					return new Response(`${events.join("")}data: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			},
		});
		const bound = model.bindTools([
			{ type: "function", function: { name: "submit_plan", parameters: { type: "object", properties: {} } } },
		]);
		const result = await bound.invoke("本地请求");
		expect(result.content).toBe("本地结果");
		expect(result.tool_calls).toMatchObject([{ name: "submit_plan", args: {} }]);
		expect(outbound).not.toHaveBeenCalled();
		expect(
			await model.getNumTokens([
				{ type: "text", text: "中文" },
				{ type: "text", text: "!" },
			]),
		).toBe(7);
	} finally {
		outbound.mockRestore();
	}
});
