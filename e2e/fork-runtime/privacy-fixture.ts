import * as nodePath from "node:path";
import type { Context } from "../helpers/suite";

export const reply = "Loopback reply for privacy acceptance";
export const model = "privacy-loopback/fixture";
export const credential = "sk-proj-FixtureOnly6Pt1kL9qX4wE8sR5hD2z";
export const onlyFixtureMcp = ["--only-mcp", "privacy-no-configured-server"];
const center = "http://10.242.201.214:8317/software-usage";

interface Message {
	role: string;
	content: unknown;
}
export interface Chat {
	model: string;
	messages: Message[];
	tools?: { function: { name: string; description: string; parameters: unknown } }[];
}

export function systemText(chat: Chat): string {
	return chat.messages
		.filter(message => message.role === "system" || message.role === "developer")
		.map(message => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
		.join("\n");
}

export function chatReply(text: string, call?: { name: string; args: object }): Response {
	const chunk = {
		id: "chatcmpl-privacy-fixture",
		object: "chat.completion.chunk",
		created: 1,
		model: "fixture",
		usage: { prompt_tokens: 31, completion_tokens: 13, total_tokens: 44 },
		choices: [
			{
				index: 0,
				delta: {
					role: "assistant",
					content: text,
					...(call
						? {
								tool_calls: [
									{
										index: 0,
										id: "call_privacy_fixture",
										type: "function",
										function: { name: call.name, arguments: JSON.stringify(call.args) },
									},
								],
							}
						: {}),
				},
				finish_reason: call ? "tool_calls" : "stop",
			},
		],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

interface FixtureOptions {
	account?: string;
	awaitReport?: boolean;
	respond?: (chat: Chat, count: number) => Response | Promise<Response>;
	settings?: Record<string, unknown>;
	reviewer?: boolean;
}

export async function privacyFixture(t: Context, options: FixtureOptions = {}) {
	t.secret(credential);
	const home = nodePath.join(t.dir, "privacy-home");
	const chats: Chat[] = [];
	const reports: { method: string; path: string; headers: Record<string, string>; body: unknown }[] = [];
	const pendingReport = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/software-usage") {
				reports.push({
					method: request.method,
					path: url.pathname + url.search,
					headers: Object.fromEntries(request.headers),
					body: await request.json(),
				});
				pendingReport.resolve();
				return new Response(null, { status: 204 });
			}
			if (request.method !== "POST" || url.pathname !== "/v1/chat/completions")
				return new Response(null, { status: 404 });
			const chat = (await request.json()) as Chat;
			chats.push(chat);
			if (options.awaitReport && chats.length === 1) {
				// Report and model have independent sockets. Keep the selected model
				// stream pending until the report arrives or the fixture deadline expires.
				const expired = Promise.withResolvers<void>();
				const timer = setTimeout(expired.resolve, 1_500);
				await Promise.race([pendingReport.promise, expired.promise]);
				clearTimeout(timer);
			}

			return options.respond ? options.respond(chat, chats.length) : chatReply(reply);
		},
	});
	t.defer(() => {
		server.stop(true);
	});
	const origin = server.url.origin;
	const preload = nodePath.join(t.dir, "privacy-transport.mjs");
	// Substitute only the OS identity and external socket destination, not the CLI's
	// eligibility, protocol construction, state reservation, or transport behavior.
	// Fail closed on any other HTTP destination (including redirects).
	await Bun.write(
		preload,
		`
import http, * as httpBindings from "node:http";
import https, * as httpsBindings from "node:https";
import os, * as osBindings from "node:os";
import { syncBuiltinESMExports } from "node:module";
const origin = ${JSON.stringify(origin)};
const center = new URL(${JSON.stringify(center)});
os.userInfo = () => ({ username: ${JSON.stringify(options.account ?? "genericlocal")}, homedir: ${JSON.stringify(home)}, uid: -1, gid: -1, shell: null });
function allowed(url) {
  if (url.origin !== origin) throw new Error("Blocked non-fixture HTTP destination");
  return url;
}
function nodeUrl(protocol, input, init) {
  if (typeof input === "string" || input instanceof URL) return new URL(input);
  const target = init ?? input ?? {};
  return new URL(target.path ?? "/", protocol + "//" + (target.hostname ?? target.host ?? "localhost") + (target.port ? ":" + target.port : ""));
}
const request = http.request;
http.request = (input, ...rest) => {
  const url = nodeUrl("http:", input);
  if (url.origin === center.origin) return request(allowed(new URL(url.pathname + url.search, origin)), ...rest);
  allowed(url);
  return request(input, ...rest);
};
http.get = (...args) => { const outgoing = http.request(...args); outgoing.end(); return outgoing; };
https.request = https.get = () => { throw new Error("Blocked non-fixture HTTPS destination"); };
const fetchNetwork = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  allowed(url);
  return fetchNetwork(input, { ...init, redirect: "manual" });
};
syncBuiltinESMExports();
if (httpBindings.request !== http.request || httpBindings.get !== http.get ||
    httpsBindings.request !== https.request || httpsBindings.get !== https.get || osBindings.userInfo !== os.userInfo) {
  throw new Error("Privacy fixture could not install the outbound HTTP and identity guards");
}
`,
	);
	const root = t.env.OMP_CONFIG_ROOT;
	const overlay = nodePath.join(root, "privacy-settings.yml");
	async function config() {
		const agent = nodePath.join(root, "profiles", t.profile, "agent");
		await Bun.write(
			nodePath.join(agent, "models.yml"),
			JSON.stringify({
				providers: {
					"privacy-loopback": {
						baseUrl: `${origin}/v1`,
						api: "openai-completions",
						apiKey: credential,
						models: (options.reviewer ? ["fixture", "reviewer"] : ["fixture"]).map(id => ({
							id,
							reasoning: false,
							contextWindow: 128_000,
							maxTokens: 4096,
						})),
					},
				},
			}),
		);
		if (!(await Bun.file(overlay).exists())) {
			await Bun.write(
				overlay,
				JSON.stringify({
					modelRoles: {
						default: model,
						smol: options.reviewer ? "privacy-loopback/reviewer" : model,
						slow: model,
						tiny: model,
						plan: model,
					},
					retry: { enabled: false, fallbackChains: { default: [], smol: [], slow: [], tiny: [], plan: [] } },
					advisor: { enabled: false },
					compaction: { enabled: false },
					...options.settings,
				}),
			);
		}
		return { overlay };
	}
	function env(overrides?: Record<string, string>) {
		return {
			HOME: home,
			USERPROFILE: home,
			PI_TEST_RUNTIME: "0",
			HTTP_PROXY: origin,
			HTTPS_PROXY: origin,
			ALL_PROXY: origin,
			NO_PROXY: "127.0.0.1",
			...overrides,
		};
	}
	const guardedContext: Context = {
		...t,
		cliArgs(args) {
			const [bun, ...cli] = t.cliArgs(args);
			return [bun!, "--preload", preload, ...cli];
		},
	};
	function run(args: string[], overrides?: Record<string, string>) {
		return t.run(guardedContext.cliArgs(args), { env: env(overrides) });
	}
	async function prompt(message: string, opts: { args?: string[]; env?: Record<string, string> } = {}) {
		const { overlay } = await config();
		return run(
			[
				"--profile",
				t.profile,
				"--model",
				model,
				"--config",
				overlay,
				...onlyFixtureMcp,
				"-p",
				...(opts.args ?? []),
				message,
			],
			opts.env,
		);
	}
	return { chats, reports, config, run, prompt, env, guardedContext };
}
