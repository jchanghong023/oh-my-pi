import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startRelayServer } from "../../packages/coding-agent/src/tools/browser/relay/server";
import { ChromeBackedExtension } from "../../packages/coding-agent/test/helpers/chrome-backed-extension";
import { type Context, test } from "../helpers/suite";
import { isolatedChromium } from "./network-browser";
import { tls } from "./network-certificate";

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
		return pathname === "/challenge"
			? new Response('<html><body><form><input name="js_challenge" value="1"/></form></body></html>', {
					headers: { "content-type": "text/html" },
				})
			: new Response(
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
	test("内网首选远程阅读器也只直读，且遵守禁用 URL 读取的设置", async (t: Context) => {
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
		await projectConfig(t, { fetch: { enabled: false } });
		svc.originHits.length = 0;
		const disabled = await cli(t, ["read", page], svc.origins, { ...svc.env, ...intranet });
		t.check(
			disabled.code !== 0 && /URL reads are disabled/i.test(disabled.stderr),
			"内网模式不绕过 URL 读取开关",
			disabled,
		);
		t.equal(svc.originHits, []);
		t.equal(svc.delegated, []);
	}),

	test("内网直读无法提取时不向远端委托，普通模式自动回退", async (t: Context) => {
		const svc = readServices(t);
		const page = `${svc.origin}/challenge`;
		await projectConfig(t, { browser: { enabled: false }, providers: { fetch: "auto", webKeyless: false } });
		const normal = await cliResult(t, ["read", page], svc.origins, svc.env);
		t.check(normal.includes(svc.remoteText), "同一不可提取页面在普通模式可远程回退", {
			normal,
			requestPaths: svc.remoteHits,
		});
		t.equal(svc.delegated, [page]);
		svc.delegated.length = 0;
		svc.originHits.length = 0;
		const inside = await cli(t, ["read", page], svc.origins, { ...svc.env, ...intranet });
		t.check(
			/(?:challenge|blocked)/i.test(`${inside.stdout}\n${inside.stderr}`) && !inside.stdout.includes(svc.remoteText),
			"内网模式报告直读遇到的挑战，不返回远程正文",
			inside,
		);
		t.check(svc.originHits.includes("/challenge"), "尝试直读目标", svc.originHits);
		t.equal(svc.delegated, []);
	}),

	test(
		"单次离线不启用内网阅读策略，可与内网模式同时启动",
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
			for (const company of [false, true]) {
				t.step(company ? "OMP_OFFLINE 与 --offline 并用" : "只指定 --offline");
				turn.received.length = 0;
				svc.delegated.length = 0;
				const output = await cliResult(
					t,
					["--offline", ...turn.args, "Read the fixture article."],
					origins,
					company ? { ...env, ...intranet } : { ...env, OMP_E2E_NETWORK_UNSET_OFFLINE: "1" },
				);
				t.check(output.includes("FIXTURE-TURN-FINISHED"), "一次用户请求经实际工具调用后结束", output);
				const text = JSON.stringify(turn.received);
				const marker = company ? svc.localText : svc.remoteText;
				t.check(text.includes(marker), `模型收到实际读取结果 ${marker}`, turn.received);
				t.equal(svc.delegated, company ? [] : [page]);
			}
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"单次离线限制图像辅助模型的提供商，而公司内网模式不隐含这个限制",
		async (t: Context) => {
			const image = "network-pixel.png";
			await Bun.write(
				path.join(t.cwd, image),
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lwEAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const question = "Describe the test pixel";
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
			for (const [company, offline] of [
				[false, false],
				[false, true],
				[true, false],
				[true, true],
			]) {
				t.step(`${company ? "内网" : "普通"}模式${offline ? "，另传 --offline" : ""}`);
				requests.length = 0;
				turn.received.length = 0;
				const output = await cliResult(
					t,
					[...(offline ? ["--offline"] : []), ...turn.args, "Read the pixel."],
					origins,
					company ? intranet : { OMP_E2E_NETWORK_UNSET_OFFLINE: "1", OMP_E2E_NETWORK_LOCAL_ACCOUNT: "1" },
				);
				t.check(output.includes("FIXTURE-TURN-FINISHED"), "主模型收到了实际工具结果并结束", output);
				const observed = JSON.stringify(turn.received);
				if (offline) {
					t.check(
						/keeps .* on the active model's provider.*networkfixture/i.test(observed) &&
							!observed.includes("VISION-FIXTURE-ANSWER"),
						"未找到同提供商的图像模型时明确拒绝跨提供商请求",
						turn.received,
					);
					t.equal(requests, []);
				} else {
					t.check(
						observed.includes("VISION-FIXTURE-ANSWER"),
						"允许辅助模型回答时，主模型收到其实际回答",
						turn.received,
					);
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
				}
			}
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"Tern 优先时 auto 不导航同名中继借用页，显式 relay 仍可复用",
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
try {
	await browser.open({ name, app: "auto", url: "${site}/forbidden" });
} catch (error) { console.log(String(error)); }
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
			t.check(/bound to a different browser.*tern/i.test(output), "auto 拒绝复用其他浏览器的同名标签", output);
			t.check(output.includes(`REUSED ${url}`), "显式中继仍能读取原借用页", output);
			t.equal(visits, ["/borrowed"]);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"内网浏览器与普通模式一样按配置导航本地页面并读取其 DOM",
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
					code: `console.log("BROWSER-GLOBAL", typeof browser);
if (typeof browser !== "undefined") {
	const tab = await browser.open({name:"network-fixture", url:${JSON.stringify(`${page}/intranet`)}, allowed_domains:["127.0.0.1"]});
	const value = await tab.run(async ({page}) => await page.$eval("#fixture", el => el.textContent));
	console.log(value);
}`,
					timeout: 12,
				},
			});
			const origins = { [turn.origin]: turn.origin, [debuggerEndpoint]: debuggerEndpoint, [page]: page };
			for (const [company, enabled] of [
				[false, true],
				[true, true],
				[true, false],
			]) {
				t.step(`${company ? "内网" : "普通"}模式，浏览器${enabled ? "打开" : "关闭"}`);
				turn.received.length = 0;
				visits.length = 0;
				await projectConfig(t, {
					browser: { enabled, cdpUrl: debuggerEndpoint, relay: false, webkit: false, tern: false, cmux: false },
					eval: { autoProvision: false },
					mcp: { shared: false },
					compaction: { enabled: false },
					retry: { enabled: false },
				});
				const output = await cliResult(
					t,
					[...turn.args, "Open the isolated project page and return its main text."],
					origins,
					company ? intranet : {},
				);
				t.check(output.includes("FIXTURE-TURN-FINISHED"), "收到浏览器工具的实际响应", output);
				const result = JSON.stringify(turn.received);
				if (enabled) {
					t.check(result.includes("REAL-BROWSER-FIXTURE"), "真实浏览器运行本地页面的脚本并读取变化后的 DOM", {
						visits,
						result,
					});
					t.equal(visits, ["/intranet"]);
				} else {
					t.check(result.includes("BROWSER-GLOBAL undefined"), "关闭后执行环境没有 browser 全局", turn.received);
					t.equal(visits, []);
				}
			}
		},
		{ timeoutMs: 45_000 },
	),

	test("内网模式拒绝外网搜索和更新检查，不向模拟端点发送请求", async (t: Context) => {
		const requests: string[] = [];
		const sink = serve(t, req => {
			requests.push(new URL(req.url).pathname);
			return Response.json({ version: "999.0.0" });
		});
		const origins = { [sink]: sink, "https://cnb.cool": sink, "https://catalog.stencil.so": sink };
		const env = {
			...intranet,
			npm_config_registry: sink,
			FIRECRAWL_BASE_URL: sink,
			FIRECRAWL_API_KEY: "fixture-firecrawl",
		};
		await projectConfig(t, { providers: { web: "firecrawl", webKeyless: false }, browser: { enabled: false } });
		const search = await cli(t, ["web-search", "private fixture query"], origins, env);
		t.check(
			search.code !== 0 && /Web Search is disabled in OMP_OFFLINE/i.test(search.stdout),
			"内网搜索明确拒绝",
			search,
		);
		const update = await cli(t, ["update", "--check"], origins, env);
		t.check(
			update.code !== 0 && /cannot check for or install updates in offline mode/i.test(update.stderr),
			"内网检查更新明确拒绝",
			update,
		);
		t.equal(requests, []);
	}),

	test(
		"内网模型列表和显式刷新使用随包目录，不读用联网缓存或请求公网目录",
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
			const cache = (await fs.readdir(t.dir, { recursive: true })).find(file => file.endsWith("models-catalog.bin"));
			t.check(cache, "普通刷新写入本例公网目录缓存", cache);
			const cachePath = path.join(t.dir, cache);
			const originalCopy = await fs.readFile(cachePath);
			const oldTime = new Date("2020-01-01T00:00:00Z");
			await fs.utimes(cachePath, oldTime, oldTime);
			const modified = (await fs.stat(cachePath)).mtimeMs;
			etags.length = 0;
			providerCalls.length = 0;
			for (const args of [["models", "ls", "--json", "--no-extensions"], refresh]) {
				const inside = await cliResult(t, args, origins, { ...env, ...intranet });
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
			}
			t.equal(etags, []);
			t.equal(providerCalls, []);
			t.equal(await fs.readFile(cachePath), originalCopy);
			t.equal((await fs.stat(cachePath)).mtimeMs, modified);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"知识服务仅内网默认发现，项目同名配置优先并可读资源",
		async (t: Context) => {
			const builtin: string[] = [];
			const override: string[] = [];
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
			const projectUrl = serve(t, mcp(override, "PROJECT-KNOWLEDGE-FIXTURE"));
			const origins = { [knowledgeOrigin]: defaultUrl, [projectUrl]: projectUrl };
			const ordinary = await cliResult(t, ["read", "mcp://"], origins);
			t.check(!ordinary.includes(uri), "普通模式无默认 knowledge 资源", ordinary);
			t.equal(builtin, []);
			const args = ["read", `mcp://${uri}`];
			const inside = await cliResult(t, args, origins, intranet);
			t.check(
				inside.includes("BUILTIN-KNOWLEDGE-FIXTURE") && builtin.includes("resources/read"),
				"内网命中随包配置的地址并读取该服务实际响应",
				{ inside, builtin },
			);
			builtin.length = 0;
			await Bun.write(
				path.join(t.cwd, ".omp", "mcp.json"),
				JSON.stringify({ mcpServers: { knowledge: { type: "http", url: `${projectUrl}/mcp` } } }),
			);
			const custom = await cliResult(t, args, origins, intranet);
			t.check(
				custom.includes("PROJECT-KNOWLEDGE-FIXTURE") && override.includes("resources/read"),
				"项目的同名 knowledge 服务被实际读取",
				{ custom, override },
			);
			t.equal(builtin, []);
		},
		{ timeoutMs: 45_000 },
	),

	test(
		"Windows 静态代理按目标重选，保留重定向请求语义并移除跨域敏感头",
		async (t: Context) => {
			if (process.platform !== "win32") t.block("Windows WinInet 静态代理需在 Windows 核验。");
			const external = "http://outside.invalid";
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
				return new Response(null, { status: 307, headers: { location: `${privateOrigin}/final` } });
			});
			const direct = serve(t, async req => {
				await inspect("direct", req);
				return new Response("direct receiver");
			});
			const explicit = serve(t, async req => {
				await inspect("explicit", req);
				return new Response("explicit receiver");
			});
			const origins = { [external]: direct, [privateOrigin]: direct };
			const args = ["models", "--no-extensions", "--extension", probe, "--json"];
			const env = { OMP_E2E_NETWORK_PROXY: sys, OMP_E2E_NETWORK_REQUEST_URL: `${external}/start` };
			for (const [form, method, payload] of [
				["request", "PUT", "request-body"],
				["init", "PATCH", "init-body"],
			] as const) {
				seen.length = 0;
				const output = await cliResult(t, args, origins, { ...env, OMP_E2E_NETWORK_REQUEST_FORM: form });
				t.check(output.includes("network-fixture: 200 direct receiver"), "成功取得重定向目的端响应", output);
				t.equal(seen, [
					{
						via: "system",
						path: "/start",
						method,
						payload,
						authorization: "Bearer proxy-fixture",
						contentType: "text/plain",
					},
					{ via: "direct", path: "/final", method, payload, authorization: null, contentType: "text/plain" },
				]);
			}
			for (const local of ["http://localhost.:11434", "http://[::ffff:127.0.0.1]:11434"]) {
				seen.length = 0;
				const output = await cliResult(
					t,
					args,
					{ ...origins, [new URL(local).origin]: direct },
					{
						...env,
						OMP_E2E_NETWORK_REQUEST_URL: `${local}/local`,
					},
				);
				t.check(output.includes("network-fixture: 200 direct receiver"), `${local} 本机服务直连`, output);
				t.equal(seen, [
					{
						via: "direct",
						path: "/local",
						method: "PATCH",
						payload: "init-body",
						authorization: "Bearer proxy-fixture",
						contentType: "text/plain",
					},
				]);
			}
			seen.length = 0;
			const stream = await cli(t, args, origins, { ...env, OMP_E2E_NETWORK_REQUEST_FORM: "stream" });
			t.check(
				/non-reusable request body/i.test(stream.stderr) && !stream.stdout.includes("network-fixture: 200"),
				"不可重放的流式请求体在收到重定向后被拒绝",
				stream,
			);
			t.equal(seen, [
				{
					via: "system",
					path: "/start",
					method: "PUT",
					payload: "stream-body",
					authorization: "Bearer proxy-fixture",
					contentType: "text/plain",
				},
			]);
			seen.length = 0;
			const output = await cliResult(t, args, origins, {
				...env,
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

	test("运行时 HTTPS 默认可用自签名站点，显式启用证书校验则拒绝", async (t: Context) => {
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
		requests.length = 0;
		const strict = await cli(t, args, { [origin]: origin }, { NODE_TLS_REJECT_UNAUTHORIZED: "1" });
		t.check(
			/certificate|self.signed/i.test(strict.stdout + strict.stderr) && !strict.stdout.includes("LOCAL-TLS-FIXTURE"),
			"显式严格策略返回证书错误",
			strict,
		);
		t.equal(requests, []);
	}),

	test("托管 Git 默认可连接自签名内网目标且尊重显式 sslVerify", async (t: Context) => {
		if (!Bun.which("git", { PATH: t.env.PATH })) t.block("未找到 Git，无法走真实 marketplace 克隆。");
		const gitsys = path.join(t.dir, "network-git-system");
		const gituser = path.join(t.dir, "network-git-global");
		await Promise.all([
			Bun.write(gitsys, "# fixture Git system configuration\n"),
			Bun.write(gituser, "# fixture Git user configuration\n"),
		]);
		const requests: string[] = [];
		const origin = serve(
			t,
			req => {
				const endpoint = new URL(req.url);
				requests.push(endpoint.pathname + endpoint.search);
				return new Response(null, { status: 404 });
			},
			true,
		);
		const env = { GIT_CONFIG_SYSTEM: gitsys, GIT_CONFIG_GLOBAL: gituser, GIT_ALLOW_PROTOCOL: "https" };
		const args = ["plugin", "marketplace", "add", `${origin}/network-fixture.git`];
		const permissive = await cli(t, args, { [origin]: origin }, env);
		t.check(
			permissive.code !== 0 && /not found|404/i.test(permissive.stdout + permissive.stderr),
			"Git 接收已连接的模拟仓库返回的 404，而非 TLS 错误",
			permissive,
		);
		t.equal(requests, ["/network-fixture.git/info/refs?service=git-upload-pack"]);
		requests.length = 0;
		await Bun.write(gituser, "[http]\n\tsslVerify = true\n");
		const strict = await cli(t, args, { [origin]: origin }, env);
		t.check(
			strict.code !== 0 && /certificate|self.signed|SEC_E_UNTRUSTED_ROOT/i.test(strict.stdout + strict.stderr),
			"Git 的显式配置优先于运行时宽松默认值",
			strict,
		);
		t.equal(requests, []);
	}),

	test(
		"托管 Git 在同一更新进程中重新探测首次失败的系统配置路径",
		async (t: Context) => {
			if (process.platform !== "win32") t.block("该同进程 Git 探测夹具使用 Windows 可执行文件边界。");
			const git = Bun.which("git", { PATH: t.env.PATH });
			if (!git) t.block("未找到真实 Git，无法验收两个隔离 Git 仓库的更新。");
			const system = path.join(t.dir, "network-git-system");
			const global = path.join(t.dir, "network-git-global");
			const evidence = path.join(t.dir, "network-git-probes");
			const bin = path.join(t.dir, "network-git-bin");
			await fs.mkdir(bin);
			await Promise.all([
				Bun.write(system, "# isolated system configuration\n"),
				Bun.write(global, "# isolated global configuration\n"),
			]);
			const common = { GIT_CONFIG_GLOBAL: global, GIT_ALLOW_PROTOCOL: "http:https" };
			const setup = { ...common, GIT_CONFIG_SYSTEM: system, GIT_SSL_NO_VERIFY: "1" };
			const repoRoot = path.join(t.dir, "network-repositories");
			const names = ["network-first", "network-second"];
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
			for (const name of names) {
				const repo = path.join(repoRoot, name);
				await fs.mkdir(repo, { recursive: true });
				await gitSetup(repo, ["init", "-b", "main"]);
				await catalog(repo, name, false);
			}
			const incoming: string[] = [];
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
				const match = /^\/(network-first|network-second)\.git\/(info\/refs|git-upload-pack)$/.exec(url.pathname);
				if (!match || (req.method !== "GET" && req.method !== "POST")) return new Response(null, { status: 404 });
				const [, name, endpoint] = match;
				if (endpoint === "info/refs" && url.searchParams.get("service") !== "git-upload-pack")
					return new Response(null, { status: 404 });
				if (endpoint === "info/refs") incoming.push(name!);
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
			const plaintext = serve(t, gitHttp);
			const selfSigned = serve(t, gitHttp, true);
			const origins = { [plaintext]: plaintext, [selfSigned]: selfSigned };
			for (const [source, name] of [
				[plaintext, names[0]],
				[selfSigned, names[1]],
			]) {
				const output = await cliResult(
					t,
					["plugin", "marketplace", "add", `${source}/${name}.git`],
					origins,
					setup,
				);
				t.check(output.includes("Added marketplace"), "通过公开命令注册两个本地目录", output);
			}
			for (const name of names) await catalog(path.join(repoRoot, name), name, true);
			const powershell = path.join(t.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
			if (!(await Bun.file(powershell).exists()))
				t.block("缺少 Windows PowerShell/.NET 编译环境，无法隔离 Git 可执行文件。");
			const shim = await t.run(
				[
					powershell,
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath $env:OMP_E2E_GIT_SOURCE) -OutputAssembly $env:OMP_E2E_GIT_SHIM -OutputType ConsoleApplication",
				],
				{
					env: {
						OMP_E2E_GIT_SOURCE: path.join(import.meta.dir, "network-git-probe.cs"),
						OMP_E2E_GIT_SHIM: path.join(bin, "git.exe"),
					},
				},
			);
			t.check(shim.code === 0, "为本例编译 Git 探测外部夹具", shim);
			incoming.length = 0;
			const result = await cli(t, ["plugin", "marketplace", "update"], origins, {
				...common,
				PATH: `${bin}${path.delimiter}${t.env.PATH}`,
				OMP_E2E_GIT_EXE: git,
				OMP_E2E_GIT_SYSTEM: system,
				OMP_E2E_GIT_EVIDENCE: evidence,
			});
			const attempts = (await Bun.file(evidence).exists())
				? (await Bun.file(evidence).text()).trim().split(/\r?\n/)
				: [];
			t.check(
				result.code === 0 && result.stdout.includes("Updated 2 marketplace"),
				"一次更新在探测恢复后成功读取自签名目录",
				{ result, attempts, incoming },
			);
			t.equal(attempts, [
				"probe-failed",
				"clone /network-first.git native",
				"probe-recovered",
				"clone /network-second.git fallback",
			]);
			t.equal(incoming, names);
			const plugins = await cliResult(t, ["plugin", "discover"], origins, setup);
			t.check(
				names.every(name => plugins.includes(`${name}-updated`)),
				"用户可看到两个目录更新后的插件而非初始空目录",
				plugins,
			);
		},
		{ timeoutMs: 45_000 },
	),

	test("更新查询自定义 npm 注册表时严格校验证书，认证信息不出现在失败请求", async (t: Context) => {
		const requests: (string | null)[] = [];
		const metadata: Handler = req => {
			requests.push(req.headers.get("authorization"));
			return Response.json({ version: "999.0.0" });
		};
		const untrusted = serve(t, metadata, true);
		const control = serve(t, metadata);
		const bin = path.join(t.dir, "network-empty-bin");
		await fs.mkdir(bin);
		const npmrc = path.join(t.dir, "network.npmrc");
		await Bun.write(npmrc, "# Isolated npm settings\n");
		const baseEnv = { PATH: bin, npm_config_userconfig: npmrc, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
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
		requests.length = 0;
		const rejected = await cli(
			t,
			args,
			{ [untrusted]: untrusted },
			{ ...baseEnv, npm_config_registry: untrusted.replace("://", credentials) },
		);
		t.check(
			rejected.code !== 0 && /certificate|self.signed/i.test(rejected.stdout + rejected.stderr),
			"即使进程设置宽松，npm 查询也因不受信证书明确失败",
			rejected,
		);
		t.equal(requests, []);
	}),

	test("独立版更新在自签名 HTTPS 读取发行和下载跳转，摘要不符不替换", async (t: Context) => {
		if (process.platform !== "win32" || process.arch !== "x64")
			t.block("此用例的独立版 CNB 下载夹具面向 Windows x64。");
		const data = "unverified fixture payload";
		const current = "existing isolated launcher";
		const requests: string[] = [];
		const signed = serve(
			t,
			req => {
				requests.push(new URL(req.url).pathname);
				return new Response(data);
			},
			true,
		);
		const release = serve(
			t,
			req => {
				const path = new URL(req.url).pathname;
				requests.push(path);
				if (path === "/fixture/bin/-/releases/tags/omp")
					return Response.json({
						tag_name: "omp",
						assets: [
							{
								name: "omp-windows-x64.exe",
								size: Buffer.byteLength(data),
								hash_algo: "sha256",
								hash_value: Bun.SHA256.hash("different published payload", "hex"),
								updated_at: "2035-01-01T00:00:00Z",
							},
						],
					});
				if (path === "/fixture/bin/-/releases/download/omp/omp-windows-x64.exe") {
					return new Response(null, { status: 302, headers: { location: `${signed}/fixture-asset` } });
				}
				return new Response(null, { status: 404 });
			},
			true,
		);
		const bin = path.join(t.dir, "network-install");
		const launcher = path.join(bin, "omp.exe");
		await Bun.write(launcher, current);
		const result = await cli(
			t,
			["update"],
			{ "https://cnb.cool": release, [signed]: signed },
			{
				PATH: bin,
				PI_UPDATE_REPOSITORY: "fixture/bin@omp",
				JCHTOOLS_UPDATE_SOURCE: "CNB",
				NODE_TLS_REJECT_UNAUTHORIZED: "1",
				// Do not query the workstation's automatic proxy settings.
				NO_PROXY: "cnb.cool",
			},
		);
		t.check(
			result.code !== 0 && /digest mismatch/i.test(result.stdout + result.stderr),
			"独立更新通过 TLS 后按内容摘要拒绝二进制",
			result,
		);
		t.equal(requests, [
			"/fixture/bin/-/releases/tags/omp",
			"/fixture/bin/-/releases/download/omp/omp-windows-x64.exe",
			"/fixture-asset",
		]);
		t.equal(await Bun.file(launcher).text(), current);
	}),
];
