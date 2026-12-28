import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import type { Context } from "../helpers/suite";

interface Message {
	role: string;
	content: string | { text?: string }[] | null;
	tool_call_id?: string;
}

interface Request {
	messages: Message[];
	tools?: { function: { name: string } }[];
}

export type Reply = string | { name: string; args: Record<string, unknown> };
interface ProviderFailure {
	status: number;
	error: string;
}
type ScriptedReply = Reply | ProviderFailure | ((request: Request) => Reply | ProviderFailure);
export const tool = (name: string, args: Record<string, unknown>): Reply => ({ name, args });

export interface LocalModel {
	args: string[];
	env: Record<string, string>;
	requests: Request[];
	workerRequests: Request[];
	script(...replies: ScriptedReply[]): void;
	scriptWorker(marker: string, ...replies: ScriptedReply[]): void;
	settled(): void;
	result(requestIndex: number): string;
}

export async function localModel(t: Context, settings: Record<string, unknown> = {}): Promise<LocalModel> {
	const agentDir = nodePath.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent");
	const model = "e2e-local/fixture";
	const requests: Request[] = [];
	const workerRequests: Request[] = [];
	const pending: ScriptedReply[] = [];
	const workers = new Map<string, ScriptedReply[]>();
	let unexpected = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === "/v1/models")
				return Response.json({ object: "list", data: [{ id: "fixture", object: "model" }] });
			if (req.method !== "POST" || path !== "/v1/chat/completions") return new Response(null, { status: 404 });
			const request = (await req.json()) as Request;
			const prediction =
				request.messages.at(-1)?.role === "user" &&
				JSON.stringify(request.messages.at(-1)?.content).includes("<composer-prediction>");
			const lastUser = request.messages.findLast(message => message.role === "user");
			const worker = [...workers].find(([marker]) => JSON.stringify(lastUser?.content)?.includes(marker));
			const at = prediction
				? `prediction-${requests.length}`
				: worker
					? `worker-${workerRequests.push(request)}`
					: requests.push(request);
			const next = prediction ? "NO_PREDICTION" : (worker ? worker[1] : pending).shift();
			if (next === undefined) {
				unexpected++;
				t.capture(
					`unexpected-model-${at}`,
					JSON.stringify({
						tools: request.tools?.map(candidate => candidate.function.name),
						recentMessages: request.messages
							.slice(-2)
							.map(message => ({ ...message, content: JSON.stringify(message.content).slice(-800) })),
					}),
				);
			}
			const reply = typeof next === "function" ? next(request) : (next ?? "UNEXPECTED-MODEL-TURN");
			if (typeof reply === "object" && "status" in reply) {
				return Response.json({ error: { message: reply.error, type: "server_error" } }, { status: reply.status });
			}
			const delta =
				typeof reply === "string"
					? { role: "assistant", content: reply }
					: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${at}`,
									type: "function",
									function: {
										name: reply.name,
										arguments: JSON.stringify(reply.args),
									},
								},
							],
						};
			const base = { id: `chatcmpl-${at}`, object: "chat.completion.chunk", created: 0, model: "fixture" };
			const chunks = [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{
					...base,
					choices: [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }],
				},
				{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
			];
			return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(
		nodePath.join(agentDir, "config.yml"),
		JSON.stringify({
			modelRoles: Object.fromEntries(
				["default", "plan", "task", "smol", "slow", "scout", "scan", "reviewer"].map(role => [role, model]),
			),
			tools: { approvalMode: "yolo" },
			composer: { predictions: false },
			...settings,
		}),
	);
	await Bun.write(
		nodePath.join(agentDir, "models.yml"),
		`providers:\n  e2e-local:\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    auth: none\n    api: openai-completions\n    models:\n      - id: fixture\n        name: Fixture Model\n        reasoning: false\n`,
	);
	return {
		args: [
			"--model",
			model,
			"--no-extensions",
			"--no-rules",
			"--no-title",
			"--no-judge",
			"--no-spotlight",
			"--no-prewalk",
		],
		env: { PI_TEST_RUNTIME: "1" },
		requests,
		workerRequests,
		script(...replies: ScriptedReply[]) {
			pending.push(...replies);
		},
		scriptWorker(marker: string, ...replies: ScriptedReply[]) {
			workers.set(marker, replies);
		},
		settled() {
			t.equal([pending.length, unexpected], [0, 0]);
		},
		result(requestIndex: number): string {
			const content = requests[requestIndex]?.messages.at(-1)?.content;
			return typeof content === "string" ? content : (content ?? []).map(part => part.text ?? "").join("\n");
		},
	};
}
