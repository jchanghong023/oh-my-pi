import * as path from "node:path";
import type { Context } from "../helpers/suite";

export interface Message {
	role: string;
	content?: unknown;
	tool_call_id?: string;
}

export interface Chat {
	messages: Message[];
	tools?: { function: { name: string } }[];
	tool_choice?: unknown;
}

export function text(message: Message): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap(part => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join("\n");
}

export function tools(chat: Chat): string[] {
	return chat.tools?.map(tool => tool.function.name) ?? [];
}

export interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

export function call(id: string, name: string, args: object): ToolCall {
	return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export function reply(content = "", calls: ToolCall[] = [], tokens = 20): Response {
	const chunk = {
		id: "chatcmpl-e2e",
		object: "chat.completion.chunk",
		created: 1,
		model: "fixture",
		usage: { prompt_tokens: 100, completion_tokens: tokens, total_tokens: 100 + tokens },
		choices: [
			{
				index: 0,
				delta: { role: "assistant", content, tool_calls: calls.map((item, index) => ({ ...item, index })) },
				finish_reason: calls.length ? "tool_calls" : "stop",
			},
		],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

export function forbidden(): Response {
	return Response.json({ error: { message: "fixture denied request" } }, { status: 403 });
}

/** Run the real CLI against a single local Chat Completions endpoint. */
export async function provider(
	t: Context,
	respond: (chat: Chat, request: Request) => Response | Promise<Response>,
	settings: Record<string, unknown> = {},
) {
	const root = path.join(t.dir, "loopback-config");
	const agent = path.join(root, "profiles", t.profile, "agent");
	const model = "e2eloop/fixture";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0, // The owning case aborts and closes the server; held fixture streams may outlast Bun's idle default.
		async fetch(request) {
			if (new URL(request.url).pathname !== "/v1/chat/completions" || request.method !== "POST") {
				return new Response("Unknown fixture route", { status: 404 });
			}
			const body = (await request.json()) as Chat;
			if (
				body.messages.some(
					message =>
						message.role === "system" &&
						text(message).includes("Label the delegated work in the next user message"),
				)
			) {
				return reply("<title>Inspect the fixture</title>");
			}
			if (
				body.messages.some(message =>
					text(message).includes("Ephemeral side-channel turn; reuses current conversation context."),
				)
			) {
				return reply("Fixture housekeeping.");
			}
			return respond(body, request);
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	const models = JSON.stringify({
		providers: {
			e2eloop: {
				baseUrl: `${server.url.origin}/v1`,
				api: "openai-completions",
				auth: "none",
				models: [{ id: "fixture", reasoning: false, contextWindow: 128_000, maxTokens: 4096 }],
			},
		},
	});
	await Bun.write(path.join(agent, "models.yml"), models);
	const config = path.join(root, "overrides.yml");
	await Bun.write(
		config,
		JSON.stringify({
			modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
			retry: { enabled: false, fallbackChains: { default: [], smol: [], slow: [], tiny: [], plan: [] } },
			advisor: { enabled: false },
			compaction: { enabled: false },
			task: {
				completionProbe: false,
				workerThreads: 0,
				isolation: { enabled: false },
				agentModelOverrides: { scan: model, scout: model, fast: model, good: model, reviewer: model },
				...(settings.task as object | undefined),
			},
			...Object.fromEntries(Object.entries(settings).filter(([key]) => key !== "task")),
		}),
	);
	return {
		args: ["--model", model, "--config", config, "--no-title"],
		env: { OMP_CONFIG_ROOT: root, OMP_SKIP_SETUP: "1" },
	};
}
