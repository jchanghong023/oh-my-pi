// Manual only: bun packages/coding-agent/test/max-context-proxy.ts
import * as fs from "node:fs";
import type * as net from "node:net";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { REQUEST_BODY_LIMIT } from "@oh-my-pi/pi-ai/utils/request-budget";
import { readSseJson, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { discoverSessionAuthStorage } from "../src/session/auth-broker-config";
import { createWireRelay } from "./helpers/response-wire-relay";

const host = "127.0.0.1";
const tooLarge = {
	code: "request_body_too_large",
	message: `Request body too large (limit ${REQUEST_BODY_LIMIT} bytes)`,
};

interface Connection {
	sizes: { messages: number[] };
	abort: AbortController;
	previous?: { id: string; input: unknown[] };
}

async function launch(registry: ModelRegistry) {
	await registry.refreshProvider("opencode-go", "online");
	const free = registry.find("opencode-go", "free");
	if (!free?.resolveRequestModels?.().length) throw new Error("Blocked: no available opencode-go/free candidates");
	if (!(await registry.getApiKey(free))) {
		throw new Error("Blocked: sign in to OpenCode Go with omp /login or set OPENCODE_API_KEY");
	}
	const apiKey = registry.resolver(free);
	const token = crypto.randomUUID();
	const route = `/${token}/v1/responses`;
	const log = fs.createWriteStream("test-proxy.log", { flags: "a" });
	function record(protocol: string, wireBytes: number, originalBytes?: number) {
		const ok = wireBytes <= REQUEST_BODY_LIMIT;
		log.write(
			`${new Date().toISOString()} ${protocol} original=${originalBytes ?? "-"} wire=${wireBytes} ${ok ? "forward" : "403"}\n`,
		);
	}

	const respond = (body: Record<string, unknown>, signal: AbortSignal) => {
		const { context, options } = parseRequest(body);
		const { toolChoice, maxOutputTokens, temperature, topP } = options;
		const events = streamSimple(free, context, {
			apiKey,
			signal,
			maxTokens: maxOutputTokens,
			temperature,
			topP,
			toolChoice:
				typeof toolChoice === "object" && !("type" in toolChoice)
					? { type: "tool", name: toolChoice.name }
					: toolChoice,
		});
		return encodeStream(events, free.id, options, { signal });
	};

	const server = Bun.serve<Connection>({
		hostname: host,
		port: 0,
		idleTimeout: 0,
		async fetch(req, server) {
			if (new URL(req.url).pathname !== route) return new Response(null, { status: 404 });
			if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
				const connection = upgrade(server.requestIP(req)?.port);
				if (connection && server.upgrade(req, { data: connection })) return;
				return new Response(null, { status: 400 });
			}
			if (req.method !== "POST") return new Response(null, { status: 405 });
			const raw = new Uint8Array(await req.arrayBuffer());
			const encoding = req.headers.get("content-encoding") ?? "identity";
			const protocol = `HTTP/${encoding}`;
			if (raw.length > REQUEST_BODY_LIMIT) {
				record(protocol, raw.length);
				return Response.json({ error: tooLarge }, { status: 403 });
			}
			try {
				if (!["identity", "gzip", "zstd"].includes(encoding)) return new Response(null, { status: 415 });
				const bytes =
					encoding === "zstd" ? await Bun.zstdDecompress(raw) : encoding === "gzip" ? Bun.gunzipSync(raw) : raw;
				record(protocol, raw.length, bytes.length);
				const body = JSON.parse(new TextDecoder().decode(bytes));
				return new Response(respond(body, req.signal), { headers: { "content-type": "text/event-stream" } });
			} catch (error) {
				return Response.json({ error: { message: String(error) } }, { status: 400 });
			}
		},
		websocket: {
			perMessageDeflate: true,
			idleTimeout: 0,
			close(ws) {
				ws.data.abort.abort();
			},
			async message(ws, message) {
				const state = ws.data;
				const size = state.sizes.messages.shift();
				if (size === undefined) return ws.close(1011, "Missing frame size");
				const original = Buffer.byteLength(message);
				if (size > REQUEST_BODY_LIMIT) {
					record("WS", size, original);
					ws.send(JSON.stringify({ type: "error", status: 403, error: tooLarge }));
					return;
				}
				const { signal } = state.abort;
				try {
					const { type, previous_response_id: previousId, ...body } = JSON.parse(message.toString());
					record(previousId ? "WS/delta" : "WS/full", size, original);
					if (type !== "response.create" || !Array.isArray(body.input))
						throw new Error("Expected response.create with input");
					if (previousId) {
						if (!state.previous || previousId !== state.previous.id) {
							ws.send(
								JSON.stringify({
									type: "error",
									status: 400,
									error: { code: "previous_response_not_found", message: "previous_response_id not found" },
								}),
							);
							return;
						}
						body.input = state.previous.input.concat(body.input);
					}
					type Event = { type: string; response: { id: string; output: unknown[] } };
					for await (const event of readSseJson<Event>(respond(body, signal), signal)) {
						if (event.type === "response.completed") {
							state.previous = { id: event.response.id, input: body.input.concat(event.response.output) };
						}
						ws.send(JSON.stringify(event));
					}
				} catch (error) {
					if (!signal.aborted)
						ws.send(JSON.stringify({ type: "error", status: 400, error: { message: String(error) } }));
				}
			},
		},
	});

	const { relay, upgrade } = createWireRelay(server.port!);
	await using temp = await TempDir.create("omp-max-context-");
	try {
		const ready = Promise.withResolvers<void>();
		relay.once("error", ready.reject).listen(0, host, ready.resolve);
		await ready.promise;
		const address = relay.address() as net.AddressInfo;
		const baseUrl = `http://${host}:${address.port}/${token}/v1`;
		// Only the loopback hop speaks Responses. Keep the upstream alias intact for native failover.
		const model = `openai/${free.id}`;
		const provider = {
			baseUrl,
			api: "openai-responses",
			auth: "none",
			models: [
				{
					id: free.id,
					name: free.name,
					input: free.input,
					cost: free.cost,
					contextWindow: free.contextWindow,
					maxTokens: free.maxTokens,
					reasoning: false,
					preferWebsockets: true,
				},
			],
		};
		await Bun.write(temp.join("models.yml"), JSON.stringify({ providers: { openai: provider } }));
		await Bun.write(
			temp.join("config.yml"),
			JSON.stringify({
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, task: model, plan: model },
				providers: { openaiResponsesWebsockets: true, cacheWarming: "off" },
				retry: { modelFallback: false },
			}),
		);
		// OMP skips compression on rerouted URLs. Opt in only this child and exact endpoint,
		// keeping the normal compressor, byte budget and all other catalog policies intact.
		const policy = "@oh-my-pi/pi-catalog/compat/request-compression";
		const shim = temp.join("compression.js");
		await Bun.write(
			shim,
			`
			import { resolveRequestCompression as original } from ${JSON.stringify(path.resolve(import.meta.dir, "../../catalog/src/compat/request-compression.ts"))};
			export function resolveRequestCompression(model, url) {
				return url === ${JSON.stringify(`${baseUrl}/responses`)} ? { encodings: ["zstd"] } : original(model, url);
			}
		`,
		);
		await Bun.write(
			temp.join("tsconfig.json"),
			JSON.stringify({
				compilerOptions: { paths: { [policy]: [shim] } },
			}),
		);
		const child = Bun.spawn(
			[
				process.execPath,
				`--tsconfig-override=${temp.join("tsconfig.json")}`,
				path.resolve(import.meta.dir, "../src/cli.ts"),
				"--model",
				model,
				"--no-title",
				"--max-context",
				"98k",
				...Bun.argv.slice(2),
			],
			{
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				env: {
					...process.env,
					PI_CODING_AGENT_DIR: temp.path(),
					OMP_PROFILE: undefined,
					PI_PROFILE: undefined,
				},
			},
		);
		const stop = () => child.kill();
		process.on("SIGINT", stop).on("SIGTERM", stop);
		try {
			process.exitCode = await child.exited;
		} finally {
			process.off("SIGINT", stop).off("SIGTERM", stop);
		}
	} finally {
		relay.close();
		await server.stop(true);
		log.end();
	}
}

if (import.meta.main) {
	const auth = await discoverSessionAuthStorage();
	try {
		await using catalog = await TempDir.create("omp-max-context-catalog-");
		const registry = new ModelRegistry(auth, undefined, {
			ignoreLocalModelConfig: true,
			cacheDbPath: catalog.join("cache.db"),
		});
		try {
			await launch(registry);
		} finally {
			registry.dispose();
		}
	} finally {
		auth.close();
	}
}
