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
		path?: string;
		http?: (request: RequestFrame, index: number) => Response | Promise<Response>;
	} = {},
) {
	const requests: RequestFrame[] = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			if (pathname !== (options.path ?? "/v1/responses")) return new Response(null, { status: 404 });
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
				return new Response(null, { status: 400 });
			}
			const frame = await readHttpFrame(request);
			requests.push(frame);
			return options.http ? options.http(frame, requests.length) : answer("MODEL-OK", requests.length);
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
	codexProvider?: string,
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
	const codex = (baseUrl: string, entry: ObjectFrame) => ({
		baseUrl,
		api: "openai-codex-responses",
		apiKey: "fixture-codex-key",
		models: [entry],
	});
	const selected = codexProvider ? `${codexProvider}/e2e-main` : mainModel;
	const digest = { ...model("digest", 480_000, true), preferWebsockets: false };
	const providers: Record<string, ObjectFrame> = codexProvider
		? {
				[codexProvider]: codex(url, { ...model("e2e-main", 480_000), input: ["text", "image"] }),
			}
		: {
				openai: endpoint(url, [
					model("e2e-main", 480_000),
					model("e2e-small", 16_000),
					model("e2e-worker", 128_000),
					{ ...model("e2e-vision", 480_000), input: ["text", "image"] },
				]),
			};
	if (summaryUrl) {
		providers["e2e-summary"] = codexProvider ? codex(summaryUrl, digest) : endpoint(summaryUrl, [digest]);
	}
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

const startupFlags = ["--no-title", "--no-lsp", "--no-context-files"];
export const startup = ["--model", mainModel, ...startupFlags];
export const visionStartup = ["--model", "openai/e2e-vision", ...startupFlags];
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
					.filter(block => block.type === "text" || block.type === "input_text" || block.type === "output_text")
					.map(block => block.text)
					.join("")
			: "";
}

export function checkHandoff(
	t: Context,
	request: RequestFrame,
	summary: string,
	excerpt: readonly string[],
	...questions: string[]
) {
	const input = request.body.input as ObjectFrame[];
	const users = input.filter(item => item.role === "user").map(content);
	t.equal(users.length, 1 + questions.length);
	const document = users[0]!;
	t.check(
		document.includes(`<handoff>\n${summary}`) && document.includes("</handoff>"),
		"已处理的历史按原生交接文档恢复",
		document.slice(-500),
	);
	const text = input.map(content).join("\n");
	let previous = -1;
	for (const [index, part] of [summary, ...excerpt, ...questions].entries()) {
		const position = text.indexOf(part);
		const user = index <= excerpt.length ? document : users[index - excerpt.length]!;
		t.check(
			user.includes(part) && position > previous && position === text.lastIndexOf(part),
			"摘要和摘录同属一份交接文档，之后仅有按顺序提交的真实追问",
			{
				part,
				previous,
				position,
			},
		);
		previous = position;
	}
	return text;
}

export async function replies(t: Context, client: Client): Promise<string[]> {
	return (await messages(t, client)).filter(msg => msg.role === "assistant" && msg.stopReason === "stop").map(content);
}
