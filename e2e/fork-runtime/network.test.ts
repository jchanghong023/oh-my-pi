import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startRelayServer } from "../../packages/coding-agent/src/tools/browser/relay/server";
import { ChromeBackedExtension } from "../../packages/coding-agent/test/helpers/chrome-backed-extension";
import { type Context, test } from "../helpers/suite";
import { isolatedChromium } from "./network-browser";
import { tls } from "./network-certificate";
import { runtimeProvider } from "./state-provider";

type Env = Record<string, string>;
type Handler = (request: Request) => Response | Promise<Response>;
const preload = path.join(import.meta.dir, "network-transport.ts");
const probe = path.join(import.meta.dir, "network-request-extension.ts");
const knowledgeOrigin = "http://10.239.93.104:9333";
const catalogOrigin = "https://catalog.stencil.so";
const intranet = { OMP_OFFLINE: "1" };

function serve(t: Context, fetch: Handler, https = false): string {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch, ...(https && { tls }) });
	t.defer(async () => {
		await server.stop(true);
	});
	return server.url.origin;
}

function cli(t: Context, args: string[], origins: Record<string, string> = {}, env: Env = {}) {
	const [bun, ...argv] = t.cliArgs(args);
	return t.run([bun!, "--preload", preload, ...argv], {
		env: { OMP_E2E_NETWORK_ORIGINS: JSON.stringify(origins), ...env },
	});
}

function projectConfig(t: Context, value: object) {
	return Bun.write(path.join(t.cwd, ".omp", "config.yml"), JSON.stringify(value));
}

async function cliResult(t: Context, args: string[], origins?: Record<string, string>, env?: Env) {
	const result = await cli(t, args, origins, env);
	t.check(result.code === 0, `omp ${args[0]} 正常退出`, result);
	return result.stdout;
}

function readServices(t: Context) {
	const localText = "LOCAL-READ-COPPER-1742";
	const remoteText = "REMOTE-READ-COPPER-5291";
	const originHits: string[] = [];
	const remoteHits: string[] = [];
	const delegated: unknown[] = [];
	const origin = serve(t, req => {
		const { pathname } = new URL(req.url);
		originHits.push(pathname);
		return new Response(
			`<!doctype html><html><head><title>Fixture report</title></head><body><main><h1>Quarterly report</h1><p>${localText}. Revenue grew in the quarter while operating costs held steady across every segment.</p><p>The network fixture keeps all source documents and service calls within this test.</p></main></body></html>`,
			{
				headers: { "content-type": "text/html" },
			},
		);
	});
	const remote = serve(t, async req => {
		const path = new URL(req.url).pathname;
		remoteHits.push(`${req.method} ${path}`);
		if (path !== "/v2/scrape" || req.method !== "POST") return new Response(null, { status: 404 });
		delegated.push(((await req.json()) as { url?: unknown }).url);
		return Response.json({
			success: true,
			data: {
				markdown: `# Fixture report\n\n${remoteText}. The remote reader produced an independent edition of the quarterly report with details about operating costs and revenue.`,
			},
		});
	});
	return {
		origin,
		originHits,
		remoteHits,
		delegated,
		localText,
		remoteText,
		origins: { [origin]: origin, [remote]: remote },
		env: { FIRECRAWL_API_KEY: "fixture-firecrawl", FIRECRAWL_BASE_URL: remote },
	};
}

async function mockedTurn(t: Context, call: { name: string; args: object }) {
	const received: unknown[] = [];
	const origin = serve(t, async req => {
		if (new URL(req.url).pathname !== "/v1/chat/completions" || req.method !== "POST")
			return new Response(null, { status: 404 });
		const body = (await req.json()) as { messages: { role: string; content: unknown }[] };
		const result = body.messages.findLast(msg => msg.role === "tool");
		if (!result) return chatChunk("", call);
		received.push(result.content);
		return chatChunk("FIXTURE-TURN-FINISHED");
	});
	await Bun.write(
		path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"),
		JSON.stringify({
			providers: {
				networkfixture: {
					baseUrl: `${origin}/v1`,
					api: "openai-completions",
					auth: "none",
					models: [{ id: "fixture", reasoning: false, contextWindow: 128_000, maxTokens: 4096 }],
				},
			},
		}),
	);
	return {
		origin,
		received,
		args: [
			"--print",
			"--no-session",
			"--only-mcp",
			"network-test-unused",
			"--model",
			"networkfixture/fixture",
			"--tools",
			call.name,
		],
	};
}

function chatChunk(content: string, call?: { name: string; args: object }) {
	return new Response(
		`data: ${JSON.stringify({
			id: "network-fixture",
			object: "chat.completion.chunk",
			created: 1,
			model: "fixture",
			choices: [
				{
					index: 0,
					finish_reason: call ? "tool_calls" : "stop",
					delta: {
						role: "assistant",
						content,
						...(call && {
							tool_calls: [
								{
									index: 0,
									id: "fixture-call",
									type: "function",
									function: {
										name: call.name,
										arguments: JSON.stringify(call.args),
									},
								},
							],
						}),
					},
				},
			],
		})}\n\ndata: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export default [
	test("内网首选远程阅读器也只直读", async (t: Context) => {
		const svc = readServices(t);
		const page = `${svc.origin}/article`;
		await projectConfig(t, {
			fetch: { enabled: true },
			browser: { enabled: false },
			providers: { fetch: "firecrawl", webKeyless: false },
		});
		const normal = await cliResult(t, ["read", page], svc.origins, svc.env);
		t.check(normal.includes(svc.remoteText), "普通模式返回配置的远程阅读正文", {
			normal,
			requestPaths: svc.remoteHits,
		});
		t.equal(svc.delegated, [page]);
		svc.originHits.length = 0;
		svc.delegated.length = 0;
		const inside = await cliResult(t, ["read", page], svc.origins, { ...svc.env, ...intranet });
		t.check(inside.includes(svc.localText) && !inside.includes(svc.remoteText), "内网模式显示本地直读正文", inside);
		t.check(svc.originHits.includes("/article"), "内网页面收到直读请求", svc.originHits);
		t.equal(svc.delegated, []);
	}),
	test(
		"单次离线不启用内网阅读策略",
		async (t: Context) => {
			const svc = readServices(t);
			const page = `${svc.origin}/article`;
			const turn = await mockedTurn(t, { name: "read", args: { path: page } });
			await projectConfig(t, {
				browser: { enabled: false },
				mcp: { shared: false },
				providers: { fetch: "firecrawl", webKeyless: false },
				compaction: { enabled: false },
				retry: { enabled: false },
			});
			const origins = { ...svc.origins, [turn.origin]: turn.origin };
			const env = { ...svc.env, OMP_E2E_NETWORK_LOCAL_ACCOUNT: "1" };
			const output = await cliResult(t, ["--offline", ...turn.args, "Read the fixture article."], origins, {
				...env,
				OMP_E2E_NETWORK_UNSET_OFFLINE: "1",
			});
			t.check(output.includes("FIXTURE-TURN-FINISHED"), "一次用户请求经实际工具调用后结束", output);
			const text = JSON.stringify(turn.received);
			const marker = svc.remoteText;
			t.check(text.includes(marker), `模型收到实际读取结果 ${marker}`, turn.received);
			t.equal(svc.delegated, [page]);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"内网可用配置的图像辅助模型读取图片",
		async (t: Context) => {
			const image = "network-pixel.png";
			await Bun.write(
				path.join(t.cwd, image),
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lwEAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const question = "What color is this image?";
			const turn = await mockedTurn(t, {
				name: "read",
				args: { path: `${image}?q=${encodeURIComponent(question)}` },
			});
			const requests: { model: string; messages: unknown }[] = [];
			const vision = serve(t, async req => {
				if (new URL(req.url).pathname !== "/v1/chat/completions" || req.method !== "POST")
					return new Response(null, { status: 404 });
				requests.push((await req.json()) as { model: string; messages: unknown });
				return chatChunk("VISION-FIXTURE-ANSWER");
			});
			const file = Bun.file(path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"));
			const models = (await file.json()) as { providers: Record<string, unknown> };
			models.providers.networkvision = {
				baseUrl: `${vision}/v1`,
				api: "openai-completions",
				auth: "none",
				models: [
					{
						id: "vision-fixture",
						input: ["text", "image"],
						reasoning: false,
						contextWindow: 128_000,
						maxTokens: 4096,
					},
				],
			};
			await Bun.write(file, JSON.stringify(models));
			await projectConfig(t, {
				modelRoles: { vision: "networkvision/vision-fixture" },
				browser: { enabled: false },
				compaction: { enabled: false },
				retry: { enabled: false },
				mcp: { shared: false },
			});
			const origins = { [turn.origin]: turn.origin, [vision]: vision };
			const output = await cliResult(t, [...turn.args, "Describe the image."], origins, intranet);
			t.check(output.includes("FIXTURE-TURN-FINISHED"), "主模型收到了实际工具结果并结束", output);
			const observed = JSON.stringify(turn.received);
			t.check(observed.includes("VISION-FIXTURE-ANSWER"), "允许辅助模型回答时，主模型收到其实际回答", turn.received);
			t.equal(
				requests.map(({ model }) => model),
				["vision-fixture"],
			);
			const sent = JSON.stringify(
				(requests[0]?.messages as { role: string; content: unknown }[])?.filter(msg => msg.role === "user"),
			);
			t.check(
				sent.includes(question) && /data:image\/(?:png|jpeg|webp);base64,/.test(sent),
				"配置的辅助入口收到问题和测试图片",
				sent.slice(0, 300),
			);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"显式使用中继复用指定的借用页且不改变地址",
		async (t: Context) => {
			const cdpUrl = await isolatedChromium(
				t,
				serve(t, () => new Response(null, { status: 403 })),
			);
			const visits: string[] = [];
			const site = serve(t, request => {
				const route = new URL(request.url).pathname;
				if (route !== "/favicon.ico") visits.push(route);
				return new Response("<title>Borrowed fixture</title>", { headers: { "content-type": "text/html" } });
			});
			const url = `${site}/borrowed`;
			const target = (await (await fetch(`${cdpUrl}/json/new?${url}`, { method: "PUT" })).json()) as { id: string };
			const version = (await (await fetch(`${cdpUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string };
			const relay = startRelayServer({ port: 0, group: false });
			t.defer(() => relay.stop());
			const relayUrl = `http://127.0.0.1:${relay.port}`;
			const extension = await ChromeBackedExtension.connect(
				relay.port,
				version.webSocketDebuggerUrl,
				target.id,
				url,
			);
			t.defer(() => extension.close());
			const turn = await mockedTurn(t, {
				name: "eval",
				args: {
					language: "js",
					code: `const name = "borrowed";
await browser.open({ name, app: "relay", target: "/borrowed" });
const original = await browser.open({ name, app: "relay" });
console.log("REUSED", await original.run(async ({page}) => page.url()));`,
				},
			});
			await projectConfig(t, {
				browser: { enabled: true, relay: true, relayUrl, cdpUrl, tern: true },
				eval: { autoProvision: false },
				mcp: { shared: false },
			});
			await cliResult(
				t,
				[...turn.args, "Check the isolated borrowed page."],
				{ [turn.origin]: turn.origin, [cdpUrl]: cdpUrl, [relayUrl]: relayUrl, [site]: site },
				{ TERN_PANE: "42", TERN_PANE_SOCKET: path.join(t.dir, "tern.sock"), PI_BROWSER_TERN: "1" },
			);
			const output = JSON.stringify(turn.received);
			t.check(output.includes(`REUSED ${url}`), "显式中继仍能读取原借用页", output);
			t.equal(visits, ["/borrowed"]);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"内网浏览器按配置导航本地页面并读取其 DOM",
		async (t: Context) => {
			const proxy = serve(t, () => new Response(null, { status: 403 }));
			const debuggerEndpoint = await isolatedChromium(t, proxy);
			const visits: string[] = [];
			const page = serve(t, req => {
				const url = new URL(req.url);
				if (url.pathname !== "/intranet") return new Response(null, { status: 404 });
				visits.push(url.pathname);
				return new Response(
					"<!doctype html><title>Network fixture</title><main id='fixture'>before script</main>" +
						"<script>document.querySelector('#fixture').textContent = 'REAL-BROWSER-FIXTURE';</script>",
					{
						headers: { "content-type": "text/html" },
					},
				);
			});
			const turn = await mockedTurn(t, {
				name: "eval",
				args: {
					language: "js",
					code: `	const tab = await browser.open({name:"network-fixture", url:${JSON.stringify(`${page}/intranet`)}, allowed_domains:["127.0.0.1"]});
	const value = await tab.run(async ({page}) => await page.$eval("#fixture", el => el.textContent));
	console.log(value);
`,
					timeout: 12,
				},
			});
			const origins = { [turn.origin]: turn.origin, [debuggerEndpoint]: debuggerEndpoint, [page]: page };
			await projectConfig(t, {
				browser: {
					enabled: true,
					cdpUrl: debuggerEndpoint,
					relay: false,
					webkit: false,
					tern: false,
					cmux: false,
				},
				eval: { autoProvision: false },
				mcp: { shared: false },
				compaction: { enabled: false },
				retry: { enabled: false },
			});
			const output = await cliResult(
				t,
				[...turn.args, "Open the isolated project page and return its main text."],
				origins,
				intranet,
			);
			t.check(output.includes("FIXTURE-TURN-FINISHED"), "收到浏览器工具的实际响应", output);
			const result = JSON.stringify(turn.received);
			t.check(result.includes("REAL-BROWSER-FIXTURE"), "真实浏览器运行本地页面的脚本并读取变化后的 DOM", {
				visits,
				result,
			});
			t.equal(visits, ["/intranet"]);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"内网刷新模型列表使用随包目录，不读用联网缓存或请求公网目录",
		async (t: Context) => {
			const remoteId = "claude-fixture-catalog-317";
			const etags: (string | null)[] = [];
			const catalog = serve(t, req => {
				if (new URL(req.url).pathname !== "/models.json.zstd") return new Response(null, { status: 404 });
				etags.push(req.headers.get("if-none-match"));
				return Response.json(
					{ anthropic: { models: { [remoteId]: { tool_call: true, reasoning: true } } } },
					{ headers: { etag: '"fixture-catalog"' } },
				);
			});
			const providerCalls: string[] = [];
			const anthropic = serve(t, req => {
				providerCalls.push(new URL(req.url).pathname);
				return Response.json({ data: [{ id: remoteId, type: "model", display_name: "Catalog-only fixture" }] });
			});
			const claude = path.join(t.dir, "network-claude");
			await Bun.write(
				path.join(claude, "settings.json"),
				JSON.stringify({
					env: {
						ANTHROPIC_BASE_URL: anthropic,
						ANTHROPIC_AUTH_TOKEN: "company-fixture-token",
					},
				}),
			);
			const origins = { [catalogOrigin]: catalog, "https://api.anthropic.com": anthropic, [anthropic]: anthropic };
			const env = { CLAUDE_CONFIG_DIR: claude, ANTHROPIC_API_KEY: "sk-ant-fixture" };
			const refresh = ["models", "refresh", "--json", "--no-extensions"];
			const ordinary = await cliResult(t, refresh, origins, env);
			t.check(ordinary.includes(`anthropic/${remoteId}`), "模拟公网目录真实出现在普通刷新列表", ordinary);
			t.check(
				etags.length > 0 && providerCalls.includes("/v1/models"),
				"普通刷新请求公网目录和 provider 的隔离替身",
				{ etags, providerCalls },
			);
			etags.length = 0;
			providerCalls.length = 0;
			const inside = await cliResult(t, refresh, origins, { ...env, ...intranet });
			const { models } = JSON.parse(inside) as { models: { selector: string }[] };
			const selectors = models.map(model => model.selector);
			t.check(
				selectors.some(s => s.startsWith("company/")),
				"显示随包内置公司模型",
				selectors.slice(0, 12),
			);
			t.check(
				selectors.some(s => s.startsWith("anthropic/")) && !selectors.includes(`anthropic/${remoteId}`),
				"仍显示随包 Anthropic 模型，但不合并联网缓存的独有模型",
				selectors.filter(s => s.startsWith("anthropic/")).slice(0, 12),
			);
			t.equal(etags, []);
			t.equal(providerCalls, []);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"内网读取默认知识服务资源",
		async (t: Context) => {
			const builtin: string[] = [];
			const uri = "fixture://knowledge/only-resource";
			function mcp(hits: string[], text: string): Handler {
				return async req => {
					if (new URL(req.url).pathname !== "/mcp" || req.method !== "POST")
						return new Response(null, { status: 405 });
					const { id, method, params } = (await req.json()) as {
						id?: number | string;
						method: string;
						params?: { uri?: string };
					};
					hits.push(method);
					if (id === undefined) return new Response(null, { status: 202 });
					let result: object;
					switch (method) {
						case "initialize":
							result = {
								protocolVersion: "2025-11-25",
								capabilities: { resources: {} },
								serverInfo: { name: "knowledge-fixture", version: "1.0.0" },
							};
							break;
						case "resources/list":
							result = { resources: [{ uri, name: "Fixture knowledge" }] };
							break;
						case "resources/templates/list":
							result = { resourceTemplates: [] };
							break;
						case "resources/read":
							if (params?.uri !== uri)
								return Response.json({
									jsonrpc: "2.0",
									id,
									error: { code: -32602, message: "unknown fixture URI" },
								});
							result = { contents: [{ uri, mimeType: "text/plain", text }] };
							break;
						default:
							return Response.json({
								jsonrpc: "2.0",
								id,
								error: { code: -32601, message: "unknown fixture method" },
							});
					}
					return Response.json({ jsonrpc: "2.0", id, result });
				};
			}
			const defaultUrl = serve(t, mcp(builtin, "BUILTIN-KNOWLEDGE-FIXTURE"));
			const origins = { [knowledgeOrigin]: defaultUrl };
			const args = ["read", `mcp://${uri}`];
			const inside = await cliResult(t, args, origins, intranet);
			t.check(
				inside.includes("BUILTIN-KNOWLEDGE-FIXTURE") && builtin.includes("resources/read"),
				"内网命中随包配置的地址并读取该服务实际响应",
				{ inside, builtin },
			);

			t.step("项目只填写知识服务 URL，打印模式查询覆盖服务的资源");
			const project: string[] = [];
			const origin = serve(t, mcp(project, "PROJECT-KNOWLEDGE-FIXTURE"));
			await Bun.write(
				path.join(t.cwd, ".omp", "mcp.json"),
				JSON.stringify({ mcpServers: { knowledge: { url: `${origin}/mcp` } } }),
			);
			const fixture = await runtimeProvider(t, () => "Unexpected model request");
			const result = await cli(
				t,
				[...fixture.args, "--no-session", "-p", "/mcp resources"],
				{
					...origins,
					[origin]: origin,
				},
				fixture.env,
			);
			t.check(
				result.code === 0 && result.stderr.includes(`knowledge/${uri}`) && project.includes("resources/list"),
				"本地命令从项目指定的 HTTP 服务列出资源",
				{ result, project },
			);
			t.equal(fixture.chats.length, 0);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"Windows 显式代理覆盖系统代理设置",
		async (t: Context) => {
			if (process.platform !== "win32") t.block("Windows WinInet 静态代理需在 Windows 核验。");
			const privateOrigin = "http://fixture.huawei.com";
			const seen: object[] = [];
			const inspect = async (via: string, req: Request) => {
				seen.push({
					via,
					path: new URL(req.url).pathname,
					method: req.method,
					payload: await req.text(),
					authorization: req.headers.get("authorization"),
					contentType: req.headers.get("content-type"),
				});
			};
			const sys = serve(t, async req => {
				await inspect("system", req);
				return new Response("system receiver");
			});
			const explicit = serve(t, async req => {
				await inspect("explicit", req);
				return new Response("explicit receiver");
			});
			const origins = { [privateOrigin]: sys };
			const args = ["models", "--no-extensions", "--extension", probe, "--json"];
			const output = await cliResult(t, args, origins, {
				OMP_E2E_NETWORK_PROXY: sys,
				PI_PROXY: explicit,
				OMP_E2E_NETWORK_REQUEST_URL: `${privateOrigin}/override`,
			});
			t.check(output.includes("network-fixture: 200 explicit receiver"), "公司网地址仍遵从显式代理", output);
			t.equal(seen, [
				{
					via: "explicit",
					path: "/override",
					method: "PATCH",
					payload: "init-body",
					authorization: "Bearer proxy-fixture",
					contentType: "text/plain",
				},
			]);
		},
		{ timeoutMs: 50_000 },
	),

	test("运行时 HTTPS 默认可用自签名站点", async (t: Context) => {
		const requests: string[] = [];
		const origin = serve(
			t,
			req => {
				requests.push(new URL(req.url).pathname);
				return new Response("LOCAL-TLS-FIXTURE");
			},
			true,
		);
		await projectConfig(t, { browser: { enabled: false }, providers: { fetch: "local", webKeyless: false } });
		const args = ["read", `${origin}/tls-page`];
		const output = await cliResult(t, args, { [origin]: origin });
		t.check(
			output.includes("LOCAL-TLS-FIXTURE") && requests.includes("/tls-page"),
			"默认运行请求完成自签名 HTTPS 握手并收到页面",
			{ output, requests },
		);
	}),
	test(
		"托管 Git 可注册和更新自签名 HTTPS 插件市场",
		async (t: Context) => {
			const git = Bun.which("git", { PATH: t.env.PATH });
			if (!git) t.block("未找到真实 Git，无法验收隔离 Git 仓库的更新。");
			const system = path.join(t.dir, "network-git-system");
			const global = path.join(t.dir, "network-git-global");
			await Promise.all([
				Bun.write(system, "# isolated system configuration\n"),
				Bun.write(global, "# isolated global configuration\n"),
			]);
			const common = { GIT_CONFIG_GLOBAL: global, GIT_ALLOW_PROTOCOL: "http:https" };
			const setup = { ...common, GIT_CONFIG_SYSTEM: system };
			const repoRoot = path.join(t.dir, "network-repositories");
			const name = "network-market";
			async function gitSetup(repo: string, args: string[]) {
				const result = await t.run([git!, ...args], { cwd: repo, env: setup });
				t.check(result.code === 0, `创建隔离 Git 仓库：${args[0]}`, result);
			}
			async function catalog(repo: string, name: string, plugin: boolean) {
				await Bun.write(
					path.join(repo, ".omp-plugin", "marketplace.json"),
					JSON.stringify({
						name,
						owner: { name: "fixture" },
						plugins: plugin ? [{ name: `${name}-updated`, source: "./plugin" }] : [],
					}),
				);
				await gitSetup(repo, ["add", ".omp-plugin"]);
				await gitSetup(repo, [
					"-c",
					"user.email=fixture@example.invalid",
					"-c",
					"user.name=fixture",
					"-c",
					"commit.gpgsign=false",
					"commit",
					"-m",
					plugin ? "publish update" : "seed",
				]);
			}
			const repo = path.join(repoRoot, name);
			await fs.mkdir(repo, { recursive: true });
			await gitSetup(repo, ["init", "-b", "main"]);
			await catalog(repo, name, false);
			const active = new Set<Bun.Subprocess>();
			t.defer(async () => {
				await Promise.all(
					[...active].map(async child => {
						child.kill();
						await child.exited;
					}),
				);
			});
			const gitHttp: Handler = async req => {
				const url = new URL(req.url);
				const match = /^\/(network-market)\.git\/(info\/refs|git-upload-pack)$/.exec(url.pathname);
				if (!match || (req.method !== "GET" && req.method !== "POST")) return new Response(null, { status: 404 });
				const [, name, endpoint] = match;
				if (endpoint === "info/refs" && url.searchParams.get("service") !== "git-upload-pack")
					return new Response(null, { status: 404 });
				const input = new Uint8Array(await req.arrayBuffer());
				const child = Bun.spawn([git, "http-backend"], {
					cwd: t.cwd,
					signal: t.signal,
					stdin: input,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...t.env,
						...setup,
						GIT_PROJECT_ROOT: repoRoot,
						GIT_HTTP_EXPORT_ALL: "1",
						PATH_INFO: `/${name}/.git/${endpoint}`,
						REQUEST_METHOD: req.method,
						QUERY_STRING: url.search.slice(1),
						CONTENT_TYPE: req.headers.get("content-type") ?? "",
						CONTENT_LENGTH: String(input.byteLength),
						GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
					},
				});
				active.add(child);
				try {
					const [raw, error, code] = await Promise.all([
						new Response(child.stdout).arrayBuffer(),
						new Response(child.stderr).text(),
						child.exited,
					]);
					if (code !== 0) return new Response(error, { status: 500 });
					const bytes = Buffer.from(raw);
					const crlf = bytes.indexOf("\r\n\r\n");
					const end = crlf === -1 ? bytes.indexOf("\n\n") : crlf;
					if (end === -1) return new Response("Git CGI response has no headers", { status: 500 });
					const headers = new Headers();
					let status = 200;
					for (const line of bytes.toString("utf8", 0, end).split(/\r?\n/)) {
						const separator = line.indexOf(":");
						const key = line.slice(0, separator);
						const value = line.slice(separator + 1).trim();
						if (key.toLowerCase() === "status") status = Number.parseInt(value, 10);
						else headers.append(key, value);
					}
					return new Response(bytes.subarray(end + (crlf === -1 ? 2 : 4)), { status, headers });
				} finally {
					active.delete(child);
				}
			};
			const selfSigned = serve(t, gitHttp, true);
			const origins = { [selfSigned]: selfSigned };
			const output = await cliResult(
				t,
				["plugin", "marketplace", "add", `${selfSigned}/${name}.git`],
				origins,
				setup,
			);
			t.check(output.includes("Added marketplace"), "通过公开命令注册本地目录", output);
			await catalog(repo, name, true);
			const result = await cliResult(t, ["plugin", "marketplace", "update"], origins, setup);
			t.check(result.includes("Updated 1 marketplace"), "目录更新成功", result);
			const plugins = await cliResult(t, ["plugin", "discover"], origins, setup);
			t.check(plugins.includes(`${name}-updated`), "用户可看到目录更新后的插件而非初始空目录", plugins);
		},
		{ timeoutMs: 45_000 },
	),

	test("使用认证信息从自定义 npm 注册表查询更新", async (t: Context) => {
		const requests: (string | null)[] = [];
		const metadata: Handler = req => {
			requests.push(req.headers.get("authorization"));
			return Response.json({ version: "999.0.0" });
		};
		const control = serve(t, metadata);
		const bin = path.join(t.dir, "network-empty-bin");
		await fs.mkdir(bin);
		const npmrc = path.join(t.dir, "network.npmrc");
		await Bun.write(npmrc, "# Isolated npm settings\n");
		const baseEnv = { PATH: bin, npm_config_userconfig: npmrc };
		const args = ["update", "--check"];
		const credentials = "://fixture-user:fixture-pass@";
		const output = await cliResult(
			t,
			args,
			{ [control]: control },
			{ ...baseEnv, npm_config_registry: control.replace("://", credentials) },
		);
		t.check(output.includes("999.0.0"), "同一更新入口能从模拟注册表读取版本", output);
		t.equal(requests, ["Basic Zml4dHVyZS11c2VyOmZpeHR1cmUtcGFzcw=="]);
	}),
];
