import * as path from "node:path";
import type { Context } from "../helpers/suite";

export interface ChatMessage {
	role: string;
	content?: unknown;
	tool_call_id?: string;
}

export interface Chat {
	messages: ChatMessage[];
	tools?: { function: { name: string; parameters?: unknown } }[];
}

interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

const model = "runtime-local/runtime-fixture";

interface PromptClient {
	send(command: Record<string, unknown>): Promise<Record<string, unknown>>;
	readonly events: Record<string, unknown>[];
}

export async function sendPrompt(t: Context, client: PromptClient, id: string, message: string) {
	const admitted = await client.send({ type: "prompt", id, message });
	t.check(admitted.success === true, "公开 RPC 接纳消息", admitted);
	await t.wait(
		() => client.events.some(event => event.type === "prompt_result" && event.id === id),
		`等待 ${id} 完成`,
	);
	const result = client.events.find(event => event.type === "prompt_result" && event.id === id);
	t.check(result?.status === "completed", "模型替身的工具流程完成", result);
}

/** Start the real daemon via its CLI bootstrap, retaining process ownership for cleanup. */
export async function startDaemon(t: Context, env: Record<string, string>) {
	const daemon = Bun.spawn({
		cmd: t.cliArgs(["__omp_worker_daemon"]),
		cwd: t.cwd,
		env: { ...t.env, ...env, OMP_DAEMON_IDLE_GRACE_MS: "-1" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		signal: t.signal,
	});
	const stderr = new Response(daemon.stderr).text();
	const stop = async () => {
		if (daemon.exitCode === null) daemon.kill();
		await daemon.exited;
		t.capture("daemon stderr", await stderr);
	};
	t.defer(stop);
	await t.wait(async () => {
		const ps = await t.cli(["ps", "--json"], { env });
		if (ps.code !== 0) return false;
		const board = JSON.parse(ps.stdout) as { daemon?: { pid: number } };
		return board.daemon?.pid === daemon.pid;
	}, "本例启动的独立 daemon 已在公开进程列表出现");
	return stop;
}

export function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

type Answer = string | ToolCall[];

export async function runtimeProvider(
	t: Context,
	respond: (chat: Chat) => Answer | Promise<Answer>,
	settings: Record<string, unknown> = {},
) {
	const chats: Chat[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const chat = (await request.json()) as Chat;
			chats.push(chat);
			const answer = await respond(chat);
			const delta =
				typeof answer === "string"
					? { role: "assistant", content: answer }
					: { role: "assistant", tool_calls: answer.map((call, index) => ({ ...call, index })) };
			const chunks = [
				{ index: 0, delta, finish_reason: null },
				{ index: 0, delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" },
			]
				.map(
					choice =>
						`data: ${JSON.stringify({
							id: "runtime-e2e",
							object: "chat.completion.chunk",
							created: 1,
							model: "runtime-fixture",
							choices: [choice],
						})}\n\n`,
				)
				.join("");
			return new Response(`${chunks}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	const overlay = path.join(t.dir, "runtime-model-config.yml");
	await Bun.write(
		overlay,
		JSON.stringify({
			modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
			retry: { enabled: false, fallbackChains: { default: [], smol: [], slow: [], tiny: [], plan: [] } },
			advisor: { enabled: false },
			compaction: { enabled: false },
			...settings,
		}),
	);
	async function configure(profile = t.profile, root = t.env.OMP_CONFIG_ROOT) {
		await Bun.write(
			path.join(root, "profiles", profile, "agent", "models.yml"),
			JSON.stringify({
				providers: {
					"runtime-local": {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{
								id: "runtime-fixture",
								name: "Runtime Fixture",
								reasoning: false,
								contextWindow: 64_000,
								maxTokens: 2048,
							},
						],
					},
				},
			}),
		);
	}
	await configure();
	return {
		configure,
		chats,
		args: ["--model", model, "--config", overlay, "--no-title", "--only-mcp", "runtime-no-configured-server"],
		env: { OMP_OFFLINE: "1" },
	};
}
