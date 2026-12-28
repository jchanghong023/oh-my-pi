import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { FTP_PASSWORD, FTP_USER, LOOPBACK } from "./green-trans";

const MODEL = "inbox-fixture";
const PROVIDER = "welink-loopback";
export const MCP_SCOPE = ["--only-mcp", "welink-e2e-no-configured-server"] as const;

export async function isolatedHome(t: Context) {
	const home = path.join(t.dir, "welink-home");
	const env = {
		HOME: home,
		USERPROFILE: home,
		CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
		OTEL_SDK_DISABLED: "true",
		OMP_LOG_LEVEL: "warn",
		NO_PROXY: LOOPBACK,
		OMP_OFFLINE: "1",
	};
	await fs.mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true });
	const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
	await fs.mkdir(agent, { recursive: true });
	await Bun.write(path.join(agent, "mcp.json"), JSON.stringify({ disabledServers: ["knowledge"] }));
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			composer: { predictions: false },
			mcp: { allowedServers: [MCP_SCOPE[1]] },
		}),
	);
	const result = await t.run([process.execPath, "-e", 'console.log(require("node:os").homedir())'], { env });
	if (result.code !== 0 || !result.stdout.trim() || path.relative(home, result.stdout.trim()) !== "")
		t.block("子进程未使用隔离用户目录，不能安全启动 WeLink");
	await Bun.write(
		path.join(home, ".getsconfig"),
		`user: ${Buffer.from(FTP_USER).toString("base64")}\npass: ${FTP_PASSWORD}\nunused\nhost: ${LOOPBACK}\n`,
	);
	t.secret(FTP_PASSWORD);
	return env;
}

interface ChatRequest {
	model?: string;
	messages?: { role: string; content?: unknown }[];
}

export async function fixtureModel(
	t: Context,
	respond?: (request: ChatRequest) => Record<string, unknown> | undefined,
) {
	const requests: ChatRequest[] = [];
	const rejected: string[] = [];
	const hold = Promise.withResolvers<void>();
	const profile = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile);
	const agent = path.join(profile, "agent");
	const mock = {
		db: path.join(agent, "welink.sqlite"),
		config: path.join(agent, "models.yml"),
		requests,
		rejected,
		holdFirst: false,
		finishFirst: hold.resolve,
	};
	const encoder = new TextEncoder();
	const server = Bun.serve({
		hostname: LOOPBACK,
		port: 0,
		async fetch(request) {
			const method = `${request.method} ${new URL(request.url).pathname}`;
			if (method !== "POST /v1/chat/completions") {
				rejected.push(method);
				return new Response("unexpected operation", { status: 404 });
			}
			const body = (await request.json()) as ChatRequest;
			if (body.model !== MODEL || !Array.isArray(body.messages)) {
				rejected.push("unexpected model or malformed messages");
				return new Response("unexpected request", { status: 400 });
			}
			const number = requests.push(body);
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
				},
				async start(controller) {
					const chunk = (delta: Record<string, unknown>, finish_reason: string | null) => {
						const frame = {
							id: `chatcmpl-fixture-${number}`,
							object: "chat.completion.chunk",
							created: 1798416000,
							model: MODEL,
							choices: [{ index: 0, delta, finish_reason }],
						};
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
					};
					chunk({ role: "assistant", content: "" }, null);
					if (mock.holdFirst && number === 1) await hold.promise;
					// A live steer may cancel the held HTTP stream before it is released.
					if (cancelled || request.signal.aborted) return;
					const delta = respond?.(body) ?? { content: `模拟回执 ${number} 完成` };
					chunk(delta, null);
					chunk({}, delta.tool_calls ? "tool_calls" : "stop");
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
		},
	});
	t.defer(async () => {
		hold.resolve();
		server.stop(true);
		const logs = path.join(profile, "logs");
		const files = await fs.readdir(logs).catch(() => [] as string[]);
		const entries = await Promise.all(
			files.filter(file => file.endsWith(".log")).map(file => Bun.file(path.join(logs, file)).text()),
		);
		t.capture(
			"WeLink diagnostics",
			entries.flatMap(entry => entry.split("\n").filter(line => line.includes("WeLink inbox"))).join("\n"),
		);
	});
	await fs.mkdir(agent, { recursive: true });
	const apiKey = "test-loopback-only-not-a-real-key";
	t.secret(apiKey);
	await Bun.write(
		mock.config,
		`providers:\n  ${PROVIDER}:\n    api: openai-completions\n    baseUrl: http://${LOOPBACK}:${server.port}/v1\n    apiKey: ${apiKey}\n    models:\n      - id: ${MODEL}\n        name: Inbox Fixture\n        input: [text, image]\n        contextWindow: 32768\n        maxTokens: 1024\n`,
	);
	if (respond) {
		const model = `${PROVIDER}/${MODEL}`;
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				composer: { predictions: false },
				mcp: { allowedServers: [MCP_SCOPE[1]] },
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, plan: model, task: model, vision: model },
				task: { structured: true, prewalk: false },
			}),
		);
	}
	return mock;
}

export async function launch(t: Context, env: Record<string, string>, ...args: string[]) {
	return terminal(
		t,
		[
			"--model",
			`${PROVIDER}/${MODEL}`,
			"--models",
			`${PROVIDER}/${MODEL}`,
			"--thinking",
			"off",
			"--no-session",
			...(args.includes("--tools") ? [] : ["--no-tools"]),
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--no-rules",
			"--no-judge",
			"--no-spotlight",
			"--no-title",
			...MCP_SCOPE,
			...args,
		],
		{ env, cols: 120, rows: 34 },
	);
}

export function queue(filename: string) {
	using db = new Database(filename, { readonly: true });
	return db.transaction(() => {
		const pending = db
			.query<{ zip: Uint8Array }, []>("SELECT zip FROM inbox ORDER BY id")
			.all()
			.map(row => Buffer.from(row.zip));
		const last = db.query<{ md5: string }, []>("SELECT md5 FROM last_sent").get()?.md5;
		return { pending, last };
	})();
}
