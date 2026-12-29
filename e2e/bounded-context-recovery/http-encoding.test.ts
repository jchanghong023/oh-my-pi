import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { fence } from "../model-providers/fixtures";
import { command, configure, lean, prompt, replies, result, startup } from "./fixture";

const publicOrigin = "https://api.anthropic.com";
const marker = "KEEP-ME-IN-WIRE-PROJECTION";

function anthropicReply() {
	const frames = [
		{ type: "message_start", message: { id: "msg_fixture", usage: { input_tokens: 12, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ENCODED-DELIVERY" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
		{ type: "message_stop" },
	];
	return new Response(frames.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const scenarios = [
	["按 gzip 实际上传字节控制，可容纳超原文上限正文", "accept-gzip"],
	["压缩正文需多次缩减时继续直到可发送", "reduce-gzip"],
	["拒绝 gzip 后可重发符合预算的原文", "fallback-fits"],
	["拒绝 gzip 后不会重发已知超限的原文", "fallback-oversize"],
	["拒绝 gzip 后原文遇到 413，缩减时不再重发 gzip", 413],
	["拒绝 gzip 后原文遇到体积限制 403，缩减时不再重发 gzip", 403],
] as const;

export default scenarios.map(([title, mode]) =>
	test(`HTTP ${title}`, async (t: Context) => {
		const uploads: { encoding: string; bytes: number; plainBytes: number; carriesInstruction: boolean }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/v1/messages" || request.method !== "POST")
					return new Response(null, { status: 404 });
				const raw = new Uint8Array(await request.arrayBuffer());
				const encoding = request.headers.get("content-encoding") ?? "identity";
				const plain = encoding === "gzip" ? Bun.gunzipSync(raw) : raw;
				const parsed = JSON.parse(new TextDecoder().decode(plain));
				uploads.push({
					encoding,
					bytes: raw.length,
					plainBytes: plain.length,
					carriesInstruction: JSON.stringify(parsed.messages).includes(marker),
				});
				if (mode !== "accept-gzip" && mode !== "reduce-gzip" && encoding === "gzip") {
					return Response.json(
						{ type: "error", error: { type: "invalid_request_error", message: "Unsupported Content-Encoding" } },
						{ status: 415 },
					);
				}
				if (typeof mode === "number" && uploads.length === 2) {
					return new Response("Request body too large", { status: mode });
				}
				return anthropicReply();
			},
		});
		t.defer(() => {
			t.capture("HTTP 实际上传", JSON.stringify(uploads));
			server.stop(true);
		});
		await configure(t, server.url.origin);
		const model = "anthropic/e2e-encoding";
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: publicOrigin,
						api: "anthropic-messages",
						auth: "none",
						models: [
							{
								id: "e2e-encoding",
								name: "Loopback compression",
								contextWindow: 480_000,
								maxTokens: 1024,
								input: ["text"],
								reasoning: false,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						],
					},
				},
			}),
		);
		const env = await fence(t, server.url.origin, { [publicOrigin]: "" });
		const client = await rpc(
			t,
			[
				"--model",
				model,
				...startup.slice(2),
				...lean,
				"--max-context",
				mode === "reduce-gzip" ? "480k" : "200k",
				"--no-session",
			],
			{ env },
		);
		const symbolCount = mode === "fallback-fits" || typeof mode === "number" ? 55_000 : 125_000;
		// Incompressible ends survive repeated middle clipping. The long compressible
		// middle keeps the upload oversized through more than eight fitting passes.
		const edge =
			mode === "reduce-gzip"
				? Array.from({ length: 7000 }, (_, i) => Bun.hash(String(i)).toString(36)).join("")
				: "";
		const middle = ".".repeat(mode === "reduce-gzip" ? 1_500_000 : symbolCount);
		await prompt(t, client, "encoding", `${edge}${middle}${edge} ${marker}`);
		if (mode === "fallback-oversize") {
			t.step("编码被拒后持续执行，直到能安全改发原文；不允许传输超过 100000 字节的请求");
			await t.wait(
				() => uploads.some(frame => frame.encoding === "identity" || frame.bytes > 100_000),
				"编码被拒后在预算内改发原文并完成任务",
				20_000,
			);
		}
		await result(t, client, "encoding");
		t.equal(uploads[0]?.encoding, "gzip");
		t.check(
			uploads.every(frame => frame.bytes <= 100_000),
			"所有实际上传正文在十万字节内",
			uploads,
		);
		t.check(uploads.at(-1)?.carriesInstruction, "最终正文保留用户最新要求", uploads);
		if (mode === "accept-gzip" || mode === "reduce-gzip") {
			t.equal(uploads.length, 1);
			t.check(uploads[0]!.plainBytes > 100_000, "压缩前原文超过上限", uploads);
		} else if (mode === "fallback-fits" || typeof mode === "number") {
			t.equal(
				uploads.map(frame => frame.encoding),
				typeof mode === "number" ? ["gzip", "identity", "identity"] : ["gzip", "identity"],
			);
			if (typeof mode === "number") t.check(uploads[2]!.bytes < uploads[1]!.bytes, "按网关限制缩减原文", uploads);
			t.equal(uploads[1]?.plainBytes, uploads[0]?.plainBytes);
		} else {
			t.check(uploads[0]!.plainBytes > 100_000, "被拒的首个请求原文确实超限", uploads);
			t.equal(uploads.at(-1)?.encoding, "identity");
		}
		if (mode === "reduce-gzip") {
			// The original input alone exceeds the RPC response limit for get_messages.
			t.equal((await command(t, client, { type: "get_last_assistant_text" })).text, "ENCODED-DELIVERY");
		} else {
			t.equal(await replies(t, client), ["ENCODED-DELIVERY"]);
		}
	}),
);
