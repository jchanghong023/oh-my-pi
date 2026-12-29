import * as path from "node:path";
import {
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	GetUsableModelsResponseSchema,
	ModelDetailsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { cursorTextFrame, cursorTurnEndedFrame } from "../../packages/ai/test/helpers/uai7";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { configure, lean, prompt, replies, result, startup } from "./fixture";

export default [403, 413].map(status =>
	test(`Cursor 首次上传遇到网关体积限制 ${status} 后缩减请求并继续回答`, async (t: Context) => {
		const uploads: number[] = [];
		const streams = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
		const streamFor = (id: string) => {
			let stream = streams.get(id);
			if (!stream) {
				stream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
				streams.set(id, stream);
			}
			return stream;
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const route = new URL(request.url).pathname;
				if (route === "/agent.v1.AgentService/GetUsableModels") {
					const row = create(ModelDetailsSchema, { modelId: "fixture", displayName: "Cursor Fixture" });
					const bytes = toBinary(
						GetUsableModelsResponseSchema,
						create(GetUsableModelsResponseSchema, { models: [row] }),
					);
					return new Response(Buffer.from(bytes), { headers: { "content-type": "application/proto" } });
				}
				const body = new Uint8Array(await request.arrayBuffer());
				if (route === "/agent.v1.AgentService/RunSSE") {
					const { requestId } = fromBinary(BidiRequestIdSchema, body.subarray(5));
					const stream = streamFor(requestId);
					return new Response(new ReadableStream({ start: controller => stream.resolve(controller) }), {
						headers: { "content-type": "application/connect+proto" },
					});
				}
				if (route !== "/aiserver.v1.BidiService/BidiAppend") return new Response(null, { status: 404 });
				const append = fromBinary(BidiAppendRequestSchema, body);
				if (append.appendSeqno === 0n) {
					uploads.push(body.length);
					if (uploads.length === 1)
						return new Response(status === 403 ? "Request body too large" : null, { status });
					const controller = await streamFor(append.requestId!.requestId).promise;
					controller.enqueue(cursorTextFrame("CURSOR-RECOVERED"));
					controller.enqueue(cursorTurnEndedFrame());
					controller.close();
				}
				return new Response(null, { headers: { "content-type": "application/proto" } });
			},
		});
		t.defer(() => {
			t.capture("Cursor 上传字节", JSON.stringify(uploads));
			server.stop(true);
		});
		await configure(t, server.url.origin, { modelRoles: { default: "cursor/fixture" } });
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({ providers: { cursor: { baseUrl: server.url.origin, apiKey: "fixture-cursor-key" } } }),
		);
		const client = await rpc(t, [
			"--model",
			"cursor/fixture",
			...startup.slice(2),
			...lean,
			"--max-context",
			"200k",
			"--no-session",
		]);
		await prompt(t, client, "cursor", `${".".repeat(55_000)} 请继续回答`);
		await result(t, client, "cursor");
		t.equal(uploads.length, 2);
		t.check(uploads[1]! < uploads[0]! && uploads[0]! <= 100_000, "缩减后重新上传 Cursor 请求", uploads);
		t.equal(await replies(t, client), ["CURSOR-RECOVERED"]);
	}),
);
