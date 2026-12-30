import * as path from "node:path";
import type { Context } from "../helpers/suite";

export const MODEL = "session-fixture/local-chat";

interface WireRequest {
	messages: { role: string; content?: unknown }[];
}

function frame(choice: { delta: Record<string, unknown>; finish_reason: string | null }): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-session-fixture",
		object: "chat.completion.chunk",
		created: 1,
		model: "local-chat",
		choices: [{ index: 0, ...choice }],
	})}\n\n`;
}

export async function loopbackModel(t: Context, profile = t.profile) {
	const requests: WireRequest[] = [];
	const reply =
		frame({ delta: { role: "assistant", content: "Loopback reply" }, finish_reason: null }) +
		frame({ delta: {}, finish_reason: "stop" }) +
		"data: [DONE]\n\n";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const body = (await request.json()) as WireRequest;
			requests.push(body);
			return new Response(reply, { headers: { "Content-Type": "text/event-stream" } });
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
        input: ["text"]
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
        contextWindow: 32000
        maxTokens: 1024
`,
	);
	return requests;
}
