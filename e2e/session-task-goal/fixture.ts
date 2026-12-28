import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

export const PRIMARY = "goal-primary";
export const REVIEWER = "goal-reviewer";
const PROVIDER = "goal-e2e";
export const AUTHORIZATION = "本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。";
export const UNATTENDED = "禁止停下来等待用户决策";

interface ChatMessage {
	role: string;
	content: string | Array<{ type: string; text?: string }> | null;
}

interface ChatRequest {
	model: string;
	tool_choice?: unknown;
	messages: ChatMessage[];
	tools?: Array<{ function: { name: string } }>;
}

type FinishReason = "stop" | "tool_calls" | "length";

interface ModelCall {
	body: ChatRequest;
	cancelled: boolean;
	requestText: string;
	write(delta: Record<string, unknown>, finish?: FinishReason, inputTokens?: number): void;
	fail(): void;
}

export function messageText(message: ChatMessage): string {
	return typeof message.content === "string"
		? message.content
		: (message.content ?? [])
				.filter(part => part.type === "text")
				.map(part => part.text ?? "")
				.join("");
}

export function users(call: ModelCall): string[] {
	return call.body.messages
		.filter(message => message.role === "user")
		.map(message => messageText(message).replace(/^<system-reminder>\nToday:[^\n]*\n<\/system-reminder>/, ""));
}

export function tools(call: ModelCall): string[] {
	return (call.body.tools ?? []).map(tool => tool.function.name);
}

export function say(call: ModelCall, content: string, finish: FinishReason = "stop"): void {
	call.write({ content }, finish);
}

export function toolCall(call: ModelCall, name: string, args: Record<string, unknown>, id: string): void {
	call.write(
		{ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
		"tool_calls",
	);
}

export function verdict(
	call: ModelCall,
	kind: "pass" | "continue" | "authorization" | "pending",
	message?: string,
): void {
	say(call, JSON.stringify({ kind, ...(message !== undefined && { message }) }));
}

export async function submit(
	ui: { paste(text: string): Promise<void>; keys(key: string): Promise<void> },
	text: string,
	key = "enter",
): Promise<void> {
	await ui.paste(text);
	await ui.keys(key);
}

export async function goalFixture(t: Context, settings: Record<string, unknown> = {}) {
	const agentDir = path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent");
	const sessionDir = path.join(t.dir, "goal-sessions");
	await Promise.all([fs.mkdir(agentDir, { recursive: true }), fs.mkdir(sessionDir, { recursive: true })]);
	const calls: ModelCall[] = [];
	const encoder = new TextEncoder();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response("Unsupported fixture route", { status: 404 });
			}
			const body = (await request.json()) as ChatRequest;
			const id = `goal-response-${calls.length + 1}`;
			let streamController: ReadableStreamDefaultController<Uint8Array>;
			let finished = false;
			const call: ModelCall = {
				body,
				cancelled: false,
				requestText: body.messages.map(messageText).join("\n"),
				fail() {
					if (call.cancelled || finished) return;
					finished = true;
					const failure = {
						error: { message: "Loopback provider rejected the request.", type: "upstream_error" },
					};
					streamController.enqueue(encoder.encode(`data: ${JSON.stringify(failure)}\n\n`));
					streamController.close();
				},
				write(delta, finish, inputTokens = 100) {
					if (call.cancelled || finished) return;
					const chunk = {
						id,
						object: "chat.completion.chunk",
						model: body.model,
						created: 1,
						choices: [{ index: 0, delta, finish_reason: finish ?? null }],
						...(finish && {
							usage: { prompt_tokens: inputTokens, completion_tokens: 20, total_tokens: inputTokens + 20 },
						}),
					};
					streamController.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
					if (finish) {
						finished = true;
						streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
						streamController.close();
					}
				},
			};
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					streamController = controller;
					call.write({ role: "assistant" });
				},
				cancel() {
					call.cancelled = true;
				},
			});
			request.signal.addEventListener(
				"abort",
				() => {
					call.cancelled = true;
				},
				{ once: true },
			);
			// Custom models can receive a capability probe before their first user turn.
			if (call.requestText.trim() === "What is 17 times 23? Answer with only the number.") {
				say(call, "391");
			} else {
				calls.push(call);
			}
			return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
		},
	});
	t.defer(() => server.stop(true));
	const base = {
		defaultModel: `${PROVIDER}/${PRIMARY}`,
		enabledModels: [`${PROVIDER}/${PRIMARY}`, `${PROVIDER}/${REVIEWER}`],
		modelRoles: { default: `${PROVIDER}/${PRIMARY}`, smol: `${PROVIDER}/${REVIEWER}` },
		retry: { enabled: false },
		compaction: { enabled: false },
		composer: { predictions: false },
		statusLine: { preset: "custom", leftSegments: ["model"], rightSegments: [] },
	};
	const configFile = path.join(agentDir, "config.yml");
	const configure = (override: Record<string, unknown> = {}) =>
		Bun.write(configFile, JSON.stringify({ ...base, ...settings, ...override }));
	await configure();
	await Bun.write(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl: `${server.url.origin}/v1`,
					apiKey: "goal-e2e-fixture-key",
					api: "openai-completions",
					models: [PRIMARY, REVIEWER].map(id => ({
						id,
						name: id,
						reasoning: false,
						contextWindow: 64_000,
						maxTokens: 8_192,
					})),
				},
			},
		}),
	);

	return {
		calls,
		configure,
		async open(args: string[] = []) {
			const ui = await terminal(
				t,
				[
					"--offline",
					"--no-skills",
					"--no-title",
					"--model",
					`${PROVIDER}/${PRIMARY}`,
					"--session-dir",
					sessionDir,
					...args,
				],
				{
					cols: 124,
					rows: 44,
				},
			);
			await ui.wait(PRIMARY);
			// A painted model alone can be the startup preview, not a usable composer.
			const readiness = "/display goal-fixture-ready";
			await ui.paste(readiness);
			await t.wait(async () => {
				const screen = await ui.screen();
				if (screen.includes("Usage: /display [detailed|concise|clean")) return true;
				// The startup gate can ignore Enter while preserving the buffered draft.
				if (screen.includes(readiness)) await ui.keys("enter");
				return false;
			}, "实时输入框已开放并处理本地命令");
			return ui;
		},
		async call(index: number, model: string, marker: string) {
			await t.wait(() => calls.length > index, `模型请求 ${index + 1}：${model}，应包含 ${marker}`);
			const call = calls[index]!;
			t.equal(call.body.model, model);
			t.check(call.requestText.includes(marker), `请求包含 ${marker}`, users(call).slice(-3));
			return call;
		},
		async journal() {
			await t.wait(
				async () => (await fs.readdir(sessionDir)).some(name => name.endsWith(".jsonl")),
				"创建会话日志文件",
			);
			const names = (await fs.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"));
			t.equal(names.length, 1);
			const file = path.join(sessionDir, names[0]!);
			return { file, read: () => Bun.file(file).text() };
		},
	};
}
