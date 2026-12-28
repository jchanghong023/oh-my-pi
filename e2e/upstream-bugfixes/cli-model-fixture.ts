import * as path from "node:path";
import type { Context } from "../helpers/suite";

export interface ChatRequest {
	messages: { role: string; content: unknown }[];
}

export function modelReply(content: string, tool?: { name: string; args: object; id?: string }): Response {
	const chunk = {
		id: "chatcmpl-cli-e2e",
		object: "chat.completion.chunk",
		created: 1,
		model: "fixture",
		choices: [
			{
				index: 0,
				delta: tool
					? {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: tool.id ?? "call_cli_e2e",
									type: "function",
									function: { name: tool.name, arguments: JSON.stringify(tool.args) },
								},
							],
						}
					: { role: "assistant", content },
				finish_reason: tool ? "tool_calls" : "stop",
			},
		],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

export async function localModel(
	t: Context,
	respond: (request: ChatRequest) => Response,
	overrides: Record<string, unknown> = {},
) {
	const model = "upstreamfixture/fixture";
	const requests: ChatRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response("Unknown fixture route", { status: 404 });
			}
			const body = (await request.json()) as ChatRequest;
			requests.push(body);
			return respond(body);
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				upstreamfixture: {
					baseUrl: `${server.url.origin}/v1`,
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "fixture",
							name: "CLI isolated fixture",
							reasoning: false,
							contextWindow: 128_000,
							maxTokens: 4096,
						},
					],
				},
			},
		}),
	);
	const settings = path.join(t.dir, "cli-model-settings.json");
	await Bun.write(
		settings,
		JSON.stringify({
			modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
			retry: { enabled: false, modelFallback: false },
			advisor: { enabled: false },
			...overrides,
		}),
	);
	return { model, requests, args: ["--model", model, "--config", settings, "--no-title"] };
}
