import * as path from "node:path";
import type { Context } from "../helpers/suite";

interface Editor {
	paste(text: string): Promise<void>;
	keys(key: string): Promise<void>;
	wait(text: string, ms?: number): Promise<string>;
}

export async function enter(ui: Editor, text: string) {
	await ui.paste(text);
	await ui.wait(text, 6000);
	await ui.keys("enter");
}

export async function setTakeover(ui: Editor, mode: "on" | "off", timeoutMs?: number) {
	await enter(ui, `/welink ${mode}`);
	await ui.wait(mode === "on" ? "WeLink 接管中" : "WeLink 仅接收", timeoutMs);
}

const modelId = "yellow-fixture";
export const mobileInstruction =
	"All user-facing replies, including progress updates and final answers, MUST use concise mobile plain text.";
export interface WireMessage {
	role: string;
	content: unknown;
}
export interface WireRequest {
	messages: WireMessage[];
	model: string;
	stream?: boolean;
}
interface Plan {
	text?: string;
	thinking?: string;
	gate?: Promise<void>;
	beforeGate?: string;
	tool?: { name: string; args: Record<string, unknown> };
}
interface ModelOptions {
	modelIds?: string[];
	plan?: (request: WireRequest) => Plan | undefined;
}
export function textOf(message: WireMessage | undefined) {
	const content = message?.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.filter(part => part?.type === "text")
						.map(part => part.text)
						.join("\n")
				: "";
	// The CLI adds its date/cwd reminder and the native Steer priority notice.
	return message?.role === "user"
		? text.replace(/^(?:<system-(reminder|notice)>[\s\S]*?<\/system-\1>\s*)+/, "")
		: text;
}
export async function model(
	t: Context,
	env: Record<string, string>,
	settings: Record<string, unknown> = {},
	options: ModelOptions = {},
) {
	const requests: WireRequest[] = [];
	const plans: Plan[] = [];
	const ids = options.modelIds ?? [modelId];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions")
				return new Response(null, { status: 404 });
			const body = (await req.json()) as WireRequest;
			if (!ids.includes(body.model) || !body.stream || !Array.isArray(body.messages))
				return new Response(null, { status: 400 });
			// The public custom-provider entry also sends a capability probe; it isn't a session turn.
			const probe =
				body.messages.length === 1 &&
				textOf(body.messages[0]).trim() === "What is 17 times 23? Answer with only the number.";
			if (!probe) requests.push(body);
			const plan: Plan | undefined = probe ? { text: "391" } : (options.plan?.(body) ?? plans.shift());
			t.capture(
				"mock-model",
				JSON.stringify({
					turns: requests.length,
					probe,
					planned: !!plan,
					lastUsers: requests
						.slice(-3)
						.map(turn => textOf(turn.messages.filter(message => message.role === "user").at(-1)).slice(0, 200)),
				}),
			);
			if (!plan) return new Response("unexpected model request", { status: 400 });
			const encoder = new TextEncoder();
			const id = `chatcmpl-yellow-${requests.length}`;
			let cancelled = false;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(stream) {
						const chunk = (delta: Record<string, unknown>, reason: string | null = null) => {
							stream.enqueue(
								encoder.encode(
									`data: ${JSON.stringify({
										id,
										model: body.model,
										object: "chat.completion.chunk",
										created: 1,
										choices: [{ index: 0, delta, finish_reason: reason }],
										...(reason && {
											usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
										}),
									})}\n\n`,
								),
							);
						};
						chunk({ role: "assistant", ...(plan.beforeGate ? { content: plan.beforeGate } : {}) });
						const finish = () => {
							if (cancelled) return;
							if (plan.thinking) chunk({ reasoning_content: plan.thinking });
							if (plan.text) chunk({ content: plan.text });
							if (plan.tool)
								chunk({
									tool_calls: [
										{
											index: 0,
											id: `call_${id}`,
											type: "function",
											function: {
												name: plan.tool.name,
												arguments: JSON.stringify(plan.tool.args),
											},
										},
									],
								});
							chunk({}, plan.tool ? "tool_calls" : "stop");
							stream.enqueue(encoder.encode("data: [DONE]\n\n"));
							stream.close();
						};
						if (plan.gate) void plan.gate.then(finish);
						else finish();
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } },
			);
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	const baseUrl = server.url.origin;
	const agent = path.join(env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
	const selection = `yellow-test/${modelId}`;
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			defaultModel: selection,
			enabledModels: ids.map(id => `yellow-test/${id}`),
			modelRoles: { default: selection, smol: selection },
			retry: { enabled: false },
			compaction: { enabled: false },
			composer: { predictions: false },
			...settings,
		}),
	);
	const writeModels = (available: string[]) =>
		Bun.write(
			path.join(agent, "models.yml"),
			JSON.stringify({
				providers: {
					"yellow-test": {
						api: "openai-completions",
						apiKey: "synthetic-model-key",
						baseUrl: `${baseUrl}/v1`,
						compat: { supportsDeveloperRole: true },
						models: available.map(id => ({
							id,
							input: ["text", "image"],
							contextWindow: 64000,
							maxTokens: 4096,
						})),
					},
				},
			}),
		);
	await writeModels(ids);
	return {
		requests,
		plans,
		writeModels,
		args: [
			"--no-extensions",
			"--no-skills",
			"--no-title",
			"--only-mcp",
			"yellow-e2e-no-configured-server",
			"--model",
			selection,
		],
		env: { ...env, OMP_E2E_YELLOW_MODEL: baseUrl, OMP_SKIP_SETUP: "1" },
	};
}
