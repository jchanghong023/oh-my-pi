import * as path from "node:path";
import type { Context } from "../helpers/suite";

export const MODEL = "session-fixture/local-chat";

export interface WireMessage {
	role: string;
	content?: unknown;
}

export interface WireRequest {
	messages: WireMessage[];
}

export type Choice = { delta: Record<string, unknown>; finish_reason: string | null };

export function chatText(text: string): Choice[] {
	return [
		{ delta: { role: "assistant", content: text }, finish_reason: null },
		{ delta: {}, finish_reason: "stop" },
	];
}

export function chatTool(name: string, args: unknown, id: string): Choice[] {
	return [
		{
			delta: {
				role: "assistant",
				tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			},
			finish_reason: "tool_calls",
		},
	];
}

function frame(choice: Choice): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-session-fixture",
		object: "chat.completion.chunk",
		created: 1,
		model: "local-chat",
		choices: [{ index: 0, ...choice }],
	})}\n\n`;
}

export async function loopbackModel(
	t: Context,
	profile = t.profile,
	reply?: (body: WireRequest) => Choice[] | AsyncIterable<Choice> | Promise<Choice[] | AsyncIterable<Choice>>,
	input: readonly ("text" | "image")[] = ["text"],
) {
	const requests: WireRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const body = (await request.json()) as WireRequest;
			requests.push(body);
			const chunks = reply ? await reply(body) : chatText("Loopback reply");
			const headers = { "Content-Type": "text/event-stream" };
			if (Array.isArray(chunks)) return new Response(`${chunks.map(frame).join("")}data: [DONE]\n\n`, { headers });
			const iterator = chunks[Symbol.asyncIterator]();
			const encoder = new TextEncoder();
			return new Response(
				new ReadableStream({
					async pull(controller) {
						const next = await iterator.next();
						if (next.done) {
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						} else controller.enqueue(encoder.encode(frame(next.value)));
					},
					cancel() {
						void iterator.return?.();
					},
				}),
				{ headers },
			);
		},
	});
	t.defer(() => server.stop(true));
	const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", profile, "agent");
	await Bun.write(
		path.join(agent, "models.yml"),
		`providers:
  session-fixture:
    baseUrl: ${new URL("/v1", server.url).href}
    api: openai-completions
    apiKey: loopback-session-fixture
    models:
      - id: local-chat
        name: Loopback Chat
        reasoning: false
        input: ${JSON.stringify(input)}
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
        contextWindow: 32000
        maxTokens: 1024
`,
	);
	return requests;
}
