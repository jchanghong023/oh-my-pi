import { createWireRelay } from "../../packages/coding-agent/test/helpers/response-wire-relay";
import { rpc } from "../helpers/rpc";
import type { Context } from "../helpers/suite";
import { fence } from "../model-providers/fixtures";
import {
	answer,
	configure,
	lean,
	type ObjectFrame,
	provider,
	readHttpFrame,
	type RequestFrame,
	startup,
} from "./fixture";

interface Options {
	ws?: (frame: RequestFrame, index: number) => ObjectFrame[] | number;
	http?: (frame: RequestFrame, index: number) => Response;
	digest?: (frame: RequestFrame, index: number) => Response;
	autoCompact?: boolean;
	officialHttp?: boolean;
	bounded?: boolean;
}

interface Connection {
	id: number;
	sizes: { messages: number[] };
	abort: AbortController;
}

export async function codex(t: Context, options: Options = {}) {
	const model = "gpt-6.3-astra";
	const providerId = options.officialHttp ? "openai-codex" : "e2e-codex";
	const route = options.officialHttp ? "/backend-api/codex/responses" : "/codex/responses";
	const ws = options.officialHttp ? undefined : options.ws;
	const requests: RequestFrame[] = [];
	const order: ("ws" | "http" | "digest")[] = [];
	const errors: string[] = [];
	const { digest } = options;
	const summary = digest
		? provider(t, {
				http(frame, index) {
					order.push("digest");
					if (frame.body.model !== "digest") {
						errors.push(`Unexpected summary model: ${frame.body.model}`);
						return new Response(null, { status: 400 });
					}
					return digest(frame, index);
				},
			})
		: undefined;
	let connection = 0;
	const server = Bun.serve<Connection>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, server): Promise<Response | undefined> {
			const path = new URL(request.url).pathname;
			if (path !== route) {
				errors.push(`Unexpected Codex path: ${path}`);
				return new Response(null, { status: 404 });
			}
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
				const peer = wire?.upgrade(server.requestIP(request)?.port);
				if (peer && server.upgrade(request, { data: { ...peer, id: ++connection } })) return;
				errors.push("WebSocket upgrade without a measured connection");
				return new Response(null, { status: 400 });
			}
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const frame = await readHttpFrame(request);
			order.push("http");
			const index = requests.push(frame);
			if (frame.body.model !== model) {
				errors.push(`Unexpected HTTP model: ${frame.body.model}`);
				return new Response(null, { status: 400 });
			}
			return options.http ? options.http(frame, index) : answer("HTTP", index);
		},
		websocket: {
			perMessageDeflate: true,
			close(socket) {
				socket.data.abort.abort();
			},
			message(socket, message) {
				const wireBytes = socket.data.sizes.messages.shift();
				if (wireBytes === undefined) {
					errors.push(`Missing frame size on connection ${socket.data.id}`);
					return socket.close(1011, "Missing frame size");
				}
				const frame: RequestFrame = {
					transport: "ws",
					connection: socket.data.id,
					wireBytes,
					bodyBytes: Buffer.byteLength(message),
					body: JSON.parse(message.toString()),
				};
				order.push("ws");
				const index = requests.push(frame);
				if (frame.body.model !== model) {
					errors.push(`Unexpected WebSocket model: ${frame.body.model}`);
					return socket.close(1008, "Unexpected Codex model");
				}
				const reply = ws!(frame, index);
				if (typeof reply === "number") return socket.close(reply);
				for (const event of reply) socket.send(JSON.stringify(event));
			},
		},
	});
	const wire = ws ? createWireRelay(server.port!) : undefined;
	t.defer(async () => {
		wire?.relay.close();
		await server.stop(true);
		const frames = requests.map(({ transport, connection, encoding, wireBytes, bodyBytes, body }) => ({
			transport,
			connection,
			encoding,
			wireBytes,
			bodyBytes,
			model: body.model,
			previous: body.previous_response_id,
		}));
		t.capture("Codex wire", JSON.stringify({ order, frames, errors }));
	});
	let url = server.url.origin;
	if (wire) {
		const { relay } = wire;
		const ready = Promise.withResolvers<void>();
		relay.once("error", ready.reject).listen(0, "127.0.0.1", ready.resolve);
		await ready.promise;
		const address = relay.address();
		t.check(address && typeof address !== "string", "WebSocket 中继监听本地 TCP 端口", address);
		url = `http://127.0.0.1:${address.port}`;
	}
	const publicOrigin = "https://chatgpt.com";
	const env = options.officialHttp ? await fence(t, server.url.origin, { [publicOrigin]: "" }) : {};
	const settings = options.autoCompact
		? { compaction: { enabled: true, idleEnabled: false, keepRecentTokens: 128, methodOrder: ["soft"] } }
		: {};
	await configure(t, options.officialHttp ? `${publicOrigin}/backend-api` : url, settings, summary?.url, {
		provider: providerId,
		model,
	});
	const client = await rpc(
		t,
		[
			"--model",
			`${providerId}/${model}`,
			...startup.slice(2),
			...lean,
			...(options.bounded === false ? [] : ["--max-context", "200k"]),
			"--session-dir",
			`${t.dir}/sessions`,
		],
		{ env: { ...env, PI_CODEX_WEBSOCKET: ws ? "1" : "0", PI_REQUEST_COMPRESSION: "1" } },
	);
	return { client, requests, summaries: summary?.requests ?? [], order };
}
