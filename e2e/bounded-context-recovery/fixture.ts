import * as path from "node:path";
import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import type { Context } from "../helpers/suite";

export type ObjectFrame = Record<string, unknown>;
interface Client {
	readonly events: ObjectFrame[];
	send(frame: ObjectFrame): Promise<ObjectFrame>;
}
export interface RequestFrame {
	body: ObjectFrame;
	wireBytes?: number;
	bodyBytes: number;
	transport: "http" | "ws";
	connection?: number;
	encoding?: string;
}

export async function readHttpFrame(request: Request): Promise<RequestFrame> {
	const raw = new Uint8Array(await request.arrayBuffer());
	const encoding = request.headers.get("content-encoding") ?? "identity";
	const data = encoding === "zstd" ? await Bun.zstdDecompress(raw) : encoding === "gzip" ? Bun.gunzipSync(raw) : raw;
	return {
		transport: "http",
		encoding,
		body: JSON.parse(new TextDecoder().decode(data)),
		wireBytes: raw.length,
		bodyBytes: data.length,
	};
}

export function provider(
	t: Context,
	options: {
		http?: (request: RequestFrame, index: number) => Response | Promise<Response>;
		ws?: (request: RequestFrame, index: number) => ObjectFrame[];
		compressSocket?: boolean;
		roster?: () => ObjectFrame;
	} = {},
) {
	const requests: RequestFrame[] = [];
	let connection = 0;
	const server = Bun.serve<{ id: number }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, server) {
			const pathname = new URL(request.url).pathname;
			if (pathname === "/api/v1/models" && request.method === "GET" && options.roster)
				return Response.json(options.roster());
			if (pathname !== "/v1/responses") return new Response(null, { status: 404 });
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
				if (options.ws && server.upgrade(request, { data: { id: ++connection } })) return;
				return new Response(null, { status: 400 });
			}
			const frame = await readHttpFrame(request);
			requests.push(frame);
			return options.http ? options.http(frame, requests.length) : answer("MODEL-OK", requests.length);
		},
		websocket: {
			perMessageDeflate: options.compressSocket ?? true,
			message(socket, message) {
				const source = message.toString();
				const frame: RequestFrame = {
					transport: "ws",
					connection: socket.data.id,
					body: JSON.parse(source),
					bodyBytes: Buffer.byteLength(source),
				};
				requests.push(frame);
				for (const event of options.ws?.(frame, requests.length) ?? []) socket.send(JSON.stringify(event));
			},
		},
	});
	t.defer(() => {
		t.capture(
			`loopback ${server.port}`,
			JSON.stringify(
				requests.map(frame => ({
					transport: frame.transport,
					model: frame.body.model,
					bodyBytes: frame.bodyBytes,
					wireBytes: frame.wireBytes,
					input: JSON.stringify(frame.body.input)?.slice(-420),
				})),
			),
		);
		server.stop(true);
	});
	return { requests, url: `${server.url.origin}/v1` };
}

export function answer(text: string, index: number): Response {
	return sse(textEvents(text, `resp_${index}`));
}

export function refusal(status: number, message: string): Response {
	return Response.json({ error: { message } }, { status });
}

export const mainModel = "openai/e2e-main";

export async function configure(
	t: Context,
	url: string,
	settings: ObjectFrame = {},
	summaryUrl?: string,
	codex?: { provider: string; model: string },
) {
	const model = (id: string, contextWindow: number, reasoning = false) => ({
		id,
		name: id,
		input: ["text"],
		contextWindow,
		maxTokens: 1024,
		reasoning,
		preferWebsockets: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...(reasoning ? { thinking: { mode: "effort", efforts: ["low", "medium", "high"] } } : {}),
	});
	const endpoint = (baseUrl: string, models: ObjectFrame[]) => ({
		baseUrl,
		api: "openai-responses",
		auth: "none",
		models,
	});
	const selected = codex ? `${codex.provider}/${codex.model}` : mainModel;
	const providers = {
		[codex?.provider ?? "openai"]: codex
			? {
					baseUrl: url,
					api: "openai-codex-responses",
					apiKey: "fixture-codex-key",
					models: [model(codex.model, 480_000)],
				}
			: endpoint(url, [
					model("e2e-main", 480_000),
					model("e2e-small", 16_000),
					model("e2e-worker", 128_000),
					{ ...model("e2e-vision", 480_000), input: ["text", "image"] },
					{ ...model("e2e-cost", 480_000), cost: { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
				]),
		...(summaryUrl ? { "e2e-summary": endpoint(summaryUrl, [model("digest", 480_000, true)]) } : {}),
	};
	const agent = path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent");
	await Bun.write(path.join(agent, "models.yml"), JSON.stringify({ providers }));
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			modelRoles: {
				default: selected,
				smol: selected,
				slow: selected,
				task: selected,
				...(summaryUrl ? { compress: "e2e-summary/digest" } : {}),
			},
			defaultThinkingLevel: "off",
			providers: { openaiResponsesWebsockets: false, cacheWarming: "off" },
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 80, maxDelayMs: 1000, modelFallback: false },
			compaction: { enabled: false, idleEnabled: false, keepRecentTokens: 128 },
			bash: { allowCompoundCommands: true, direnv: "off" },
			...settings,
		}),
	);
}

export const startup = ["--model", mainModel, "--no-title", "--no-lsp", "--no-context-files"];
export const lean = ["--no-extensions", "--no-tools"];

export async function command(t: Context, client: Client, args: ObjectFrame): Promise<ObjectFrame> {
	const response = await client.send(args);
	t.check(response.success === true, `${args.type} RPC 成功`, response);
	return (response.data ?? {}) as ObjectFrame;
}

export async function prompt(t: Context, client: Client, id: string, message: string) {
	await command(t, client, { type: "prompt", id, message });
}

export async function result(t: Context, client: Client, id: string, status: string | string[] = "completed") {
	const matches = () => client.events.filter(event => event.type === "prompt_result" && event.id === id);
	await t.wait(() => matches().length > 0, `收到 ${id} 的 prompt_result`, 12_000);
	const outcomes = matches().map(event => event.status);
	t.check(
		outcomes.length === 1 && [status].flat().includes(String(outcomes[0])),
		`一次 ${id} 结算，状态为 ${status}`,
		matches(),
	);
}

export async function messages(t: Context, client: Client): Promise<ObjectFrame[]> {
	return (await command(t, client, { type: "get_messages" })).messages as ObjectFrame[];
}

export function content(message: ObjectFrame): string {
	const blocks = message.content;
	return typeof blocks === "string"
		? blocks
		: Array.isArray(blocks)
			? blocks
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("")
			: "";
}

export async function replies(t: Context, client: Client): Promise<string[]> {
	return (await messages(t, client)).filter(msg => msg.role === "assistant" && msg.stopReason === "stop").map(content);
}
