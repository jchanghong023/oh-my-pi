import * as path from "node:path";
import {
	endpoint,
	type ResponsesWireEvent,
	send,
	sse,
	textEvents,
} from "../../packages/ai/test/fixtures/openai-responses-server";
import type { Context } from "../helpers/suite";
import { answer, configure, type ObjectFrame, provider, type RequestFrame } from "./fixture";

export const launch = ["--pi", "--max-context"];

type Respond = (frame: RequestFrame, index: number) => Response | Promise<Response>;

// Encrypted reasoning is opaque on the wire and is not source text the summarizer can read.
function encrypted(length: number, seed: number) {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		bytes[i] = seed >>> 24;
	}
	return bytes.toBase64();
}

export function withReasoning(events: ResponsesWireEvent[], index: number, bytes: number) {
	const response = events.at(-1)!.response as ObjectFrame;
	const item = { type: "reasoning", id: `rs_${response.id}`, summary: [] };
	const done = { ...item, encrypted_content: encrypted(bytes, index) };
	for (const event of events) if (event.output_index === 0) event.output_index = 1;
	events.splice(
		1,
		0,
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item: done },
	);
	(response.output as ObjectFrame[]).unshift(done);
	response.usage = {
		input_tokens: 32_000,
		output_tokens: 2010,
		total_tokens: 34_010,
		output_tokens_details: { reasoning_tokens: 2000 },
	};
	return sse(events);
}

// Preserve the official origin until the final network boundary so OMP chooses its own encoding.
export async function codexGateway(t: Context, respond: Respond, summarize?: Respond, settings: ObjectFrame = {}) {
	const socket = endpoint((ws, _body, index) => send(ws, textEvents("WS-REPLY", `resp_ws_${index}`)));
	t.defer(() => socket.server.stop(true));
	const http = provider(t, { path: "/backend-api/codex/responses", http: respond });
	const summaries = provider(t, {
		path: "/v1/codex/responses",
		http: summarize ?? ((_, index) => answer("Unexpected summary", index)),
	});
	const origin = "https://chatgpt.com";
	const digest = new URL(summaries.url).origin;
	await configure(
		t,
		`${origin}/backend-api`,
		{
			providers: { cacheWarming: "off" },
			compaction: { enabled: true, idleEnabled: false },
			...settings,
		},
		summaries.url,
		"openai-codex",
	);
	const context: Context = {
		...t,
		env: {
			...t.env,
			OMP_E2E_NETWORK_ORIGINS: JSON.stringify({ [origin]: new URL(http.url).origin, [digest]: digest }),
			OMP_E2E_CODEX_SOCKET: socket.server.url.origin,
		},
		cliArgs(args) {
			const [bun, ...cli] = t.cliArgs(args);
			return [bun!, "--preload", path.join(import.meta.dir, "codex-loopback.ts"), ...cli];
		},
	};
	return { context, socket, http: http.requests, summaries: summaries.requests };
}

export function conversation(body: ObjectFrame) {
	return Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none";
}

export async function checkUpload(t: Context, frame: RequestFrame, level: 3 | 22, limit = 100_000) {
	t.equal(frame.encoding, "zstd");
	const bytes = Buffer.from(JSON.stringify(frame.body));
	t.equal(frame.bodyBytes, bytes.length);
	t.equal(frame.wireBytes, (await Bun.zstdCompress(bytes, { level })).byteLength);
	if (level === 22) {
		t.check(frame.wireBytes! <= limit, `受限请求的实际 HTTP 正文不超过 ${limit} 字节`, frame.wireBytes);
		t.equal(frame.body.previous_response_id, undefined);
	}
}
