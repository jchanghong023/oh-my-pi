import * as path from "node:path";
import type { Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

export interface ModelRequest {
	model: string;
	messages: Array<{ role: string; content: unknown }>;
}

export async function localModel(
	t: Context,
	respond: (request: ModelRequest) => Record<string, unknown> | Response | Promise<Record<string, unknown> | Response>,
) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const body = (await request.json()) as ModelRequest;
			const delta = await respond(body);
			if (delta instanceof Response) return delta;
			const chunk = {
				id: "acceptance-turn",
				object: "chat.completion.chunk",
				created: 1,
				model: body.model,
				choices: [
					{
						index: 0,
						delta: { role: "assistant", ...delta },
						finish_reason: delta.tool_calls ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	return saveModels(t, `${server.url.origin}/v1`);
}

export function modelText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/** An actual network stream which remains open until the caller releases it or OMP cancels. */
export function heldReply(model: string, text: string, onCancel: () => void) {
	const chunk = {
		id: "acceptance-held-turn",
		object: "chat.completion.chunk",
		created: 1,
		model,
		choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
	};
	return new Response(
		new ReadableStream<string>({
			start(controller) {
				controller.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
			},
			cancel() {
				onCancel();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export function invokeTool(id: string, name: string, args: Record<string, unknown>) {
	return {
		tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
	};
}

export async function saveModels(t: Context, baseUrl = "http://127.0.0.1:1/v1") {
	const root = t.env.OMP_CONFIG_ROOT;
	if (!root) t.block("本例没有隔离配置根，不能写入模型配置");
	const agent = path.join(root, "profiles", t.profile, "agent");
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				acceptance: {
					baseUrl,
					api: "openai-completions",
					type: "vllm",
					auth: "none",
					models: [
						{ id: "reason-fixture", name: "Reason Fixture", reasoning: true },
						{ id: "plain-fixture", name: "Plain Fixture", reasoning: false },
					],
				},
			},
		}),
	);
	return agent;
}

export function openEditor(t: Context, args: string[] = [], env?: Record<string, string>) {
	return terminal(
		t,
		["--model", "acceptance/plain-fixture", "--only-mcp", "acceptance-no-configured-server", ...args],
		{
			cols: 150,
			rows: 40,
			env: { OMP_SKIP_SETUP: "1", ...env },
		},
	);
}

export async function submit(
	ui: { type(text: string): Promise<void>; keys(chord: string): Promise<void> },
	text: string,
) {
	await ui.type(text);
	await ui.keys("enter");
}
