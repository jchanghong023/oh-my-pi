import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { modelArgs, service, settings } from "./fixtures";

export default [
	test("Anthropic 响应头与保活共用首响应期限，超时后重新请求", async (t: Context) => {
		const prompt = "Fixture Anthropic first-event deadline.";
		let attempts = 0;
		const provider = service(t, async wire => {
			if (wire.method !== "POST" || wire.path !== "/v1/messages") return new Response(null, { status: 404 });
			const userTurn =
				wire.body.stream === true &&
				(wire.body.messages as Record<string, unknown>[]).some(
					message => message.role === "user" && JSON.stringify(message.content).includes(prompt),
				);
			if (userTurn) attempts++;
			const first = userTurn && attempts === 1;
			const text = !userTurn ? "AUXILIARY" : first ? "LATE" : "RECOVERED";
			const events = [
				{ type: "message_start", message: { id: "msg_fixture", usage: { input_tokens: 12, output_tokens: 0 } } },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text },
				},
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
				{ type: "message_stop" },
			];
			const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			const headers = { "content-type": "text/event-stream" };
			if (!first) return new Response(body, { headers });
			// The CLI runs in another process with its own real clock. Only the combined delay exceeds 1s.
			await Bun.sleep(700);
			let timer: NodeJS.Timeout;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(Buffer.from('event: ping\ndata: {"type":"ping"}\n\n'));
						timer = setTimeout(() => {
							controller.enqueue(Buffer.from(body));
							controller.close();
						}, 700);
					},
					cancel() {
						clearTimeout(timer);
					},
				}),
				{ headers },
			);
		});
		const fixture = {
			baseUrl: provider.origin,
			api: "anthropic-messages",
			apiKey: "fixture-key",
			models: [{ id: "deadline", input: ["text"], contextWindow: 128000, maxTokens: 1024 }],
		};
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({ providers: { fixture } }),
		);
		await settings(t, { retry: { enabled: false }, providers: { cacheWarming: "off" } });
		const run = await t.cli([...modelArgs, "--model", "fixture/deadline", "-p", prompt], {
			env: { PI_STREAM_FIRST_EVENT_TIMEOUT_MS: "1000", PI_REQUEST_COMPRESSION: "0" },
		});
		t.capture("HTTP requests", JSON.stringify(provider.requests.map(r => [r.method, r.path, r.body.stream])));
		t.equal(attempts, 2);
		t.check(
			run.code === 0 && run.stdout.includes("RECOVERED") && !run.stdout.includes("LATE"),
			"仅交付重试回答",
			run,
		);
	}),
];
