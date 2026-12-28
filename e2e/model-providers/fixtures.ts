import * as nodePath from "node:path";
import type { Context } from "../helpers/suite";

export const headless = ["--no-title", "--no-lsp", "--no-extensions", "--only-mcp", "fixture-no-mcp-server"];
export const modelArgs = [...headless, "--no-session", "--no-tools"];

export interface WireRequest {
	method: string;
	path: string;
	auth: string | null;
	headers: Headers;
	body: Record<string, unknown>;
}

export function service(
	t: Context,
	respond: (wire: WireRequest) => Response | Promise<Response>,
	tls?: { cert: string; key: string },
) {
	const requests: WireRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls,
		async fetch(request) {
			const wire = {
				method: request.method,
				path: new URL(request.url).pathname,
				auth: request.headers.get("authorization"),
				headers: request.headers,
				body: request.body ? ((await request.json()) as Record<string, unknown>) : {},
			};
			requests.push(wire);
			return respond(wire);
		},
	});
	t.defer(() => server.stop(true));
	return { origin: server.url.origin, requests };
}

export function stream(model: unknown, deltas: Record<string, unknown>[], finish = "stop", usage?: object) {
	const events = [
		...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
		{ choices: [{ index: 0, delta: {}, finish_reason: finish }] },
	];
	return new Response(
		`${events.map(event => `data: ${JSON.stringify({ id: "fixture-message", model, ...event })}\n\n`).join("")}${usage ? `data: ${JSON.stringify({ model, choices: [], usage })}\n\n` : ""}data: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export function reply(wire: WireRequest, content: string) {
	return stream(wire.body.model, [{ role: "assistant", content }]);
}

export function toolCall(wire: WireRequest, name: string, args: object, reasoning?: string) {
	return stream(
		wire.body.model,
		[
			...(reasoning ? [{ role: "assistant", reasoning }] : []),
			{
				tool_calls: [
					{ index: 0, id: "fixture-call", type: "function", function: { name, arguments: JSON.stringify(args) } },
				],
			},
		],
		"tool_calls",
	);
}

/**
 * Fence the Bun HTTP boundary before OMP imports it. The real provider keeps its
 * production URL (including auth and origin checks); only socket destinations
 * change. Unknown origins fail closed and redirects never go to the Internet.
 */
export async function fence(
	t: Context,
	origin: string,
	routes: Record<string, string> = {},
	options: {
		tunnelOrigins?: string[];
		proxyOrigin?: string;
		registryAttempts?: string;
	} = {},
) {
	const proxyOrigin = options.proxyOrigin ?? origin;
	const preload = nodePath.join(t.cwd, "fixture-http.ts");
	await Bun.write(
		preload,
		`
import * as fs from "node:fs";
const loopback = ${JSON.stringify(origin)};
const proxyOrigin = ${JSON.stringify(proxyOrigin)};
const routes = ${JSON.stringify(routes)};
const tunnelOrigins = ${JSON.stringify(options.tunnelOrigins ?? [])};
const registryAttempts = ${JSON.stringify(options.registryAttempts ?? null)};
if (registryAttempts) {
	for (const name of ["spawn", "spawnSync"] as const) {
		const spawn = Bun[name];
		Bun[name] = function(options, ...rest) {
			const args = Array.isArray(options) ? options : options.cmd;
			if (args && (/(?:^|[\\\\/])reg(?:\\.exe)?$/i.test(args[0]) ||
					/\\b(Get-ItemProperty|Microsoft\\.Win32\\.Registry|reg(?:\\.exe)?\\s+query)\\b/i.test(args.join(" ")))) {
				fs.appendFileSync(registryAttempts, "registry subprocess refused\\n");
				throw new Error("E2E blocked a registry subprocess");
			}
			return Reflect.apply(spawn, Bun, [options, ...rest]);
		} as typeof spawn;
	}
}
const nativeFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async function(input, init) {
	const url = new URL(input instanceof Request ? input.url : input);
	// A production origin can use the native transport only through a loopback
	// CONNECT proxy with a closed allowlist. An absent or different proxy fails.
	if (tunnelOrigins.includes(url.origin)) {
		if (init?.proxy !== proxyOrigin) throw new Error("E2E required its local CONNECT proxy");
		return nativeFetch(input, init);
	}
	const prefix = Object.hasOwn(routes, url.origin) ? routes[url.origin] : undefined;
	if (prefix !== undefined) {
		const request = new Request(url, input instanceof Request ? new Request(input, init) : init);
		return nativeFetch(new Request(loopback + prefix + url.pathname + url.search, request), { redirect: "error", proxy: false });
	}
	if (url.origin === loopback) return nativeFetch(input, { ...init, redirect: "error", proxy: false });
	throw new Error("E2E HTTP fence refused " + url.origin);
}, nativeFetch);
(globalThis as Record<string, unknown>).__ompE2eHttpFence = true;
`,
	);
	await Bun.write(nodePath.join(t.cwd, "bunfig.toml"), 'preload = ["./fixture-http.ts"]\n');
	const probe = nodePath.join(t.cwd, "fixture-probe.ts");
	await Bun.write(probe, "if (!(globalThis as Record<string, unknown>).__ompE2eHttpFence) process.exit(1);\n");
	const proxy = { PI_PROXY: proxyOrigin, HTTPS_PROXY: proxyOrigin, HTTP_PROXY: proxyOrigin, ALL_PROXY: proxyOrigin };
	const result = await t.run([process.execPath, probe], { env: proxy });
	if (result.code !== 0) t.block(`子进程无法启用本地 HTTP 隔离：${result.stderr}`);
	return proxy;
}

export function jsonl(stdout: string): Record<string, unknown>[] {
	return stdout
		.split(/\r?\n/)
		.filter(line => line.trimStart().startsWith("{"))
		.map(line => JSON.parse(line));
}

export const testToken = "fixture-company-token";
export const testVectorToken = "fixture-company-vector-token";

export async function companySettings(t: Context, chat: string, vector?: string, token = testToken) {
	const claudeDir = nodePath.join(t.dir, "claude-fixture");
	await Bun.write(
		nodePath.join(claudeDir, "settings.json"),
		JSON.stringify({
			env: {
				ANTHROPIC_BASE_URL: chat,
				ANTHROPIC_AUTH_TOKEN: token,
				...(vector
					? { OMP_COMPANY_EMBEDDING_API_URL: vector, OMP_COMPANY_EMBEDDING_API_KEY: testVectorToken }
					: {}),
			},
		}),
	);
	return { CLAUDE_CONFIG_DIR: claudeDir, OMP_OFFLINE: "1" };
}

export function settings(t: Context, config: object) {
	return Bun.write(
		nodePath.join(t.cwd, ".omp", "config.yml"),
		JSON.stringify({ compaction: { enabled: false }, ...config }),
	);
}

export async function loopbackFallback(t: Context, baseUrl: string) {
	// Models live under this case's isolated profile, not the project settings file.
	await Bun.write(
		nodePath.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
		JSON.stringify({
			providers: {
				other: {
					baseUrl,
					api: "openai-completions",
					auth: "none",
					models: [{ id: "fixture-default", input: ["text"], contextWindow: 131072, maxTokens: 1024 }],
				},
			},
		}),
	);
}
