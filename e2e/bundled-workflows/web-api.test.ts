import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, tool } from "./model-fixture";
import { messageText, prompt } from "./openspec.test";

async function localBrowser(t: Context): Promise<string> {
	const roots = [t.env.ProgramFiles, t.env["ProgramFiles(x86)"]].filter((root): root is string => !!root);
	const names = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"];
	const binaries = await Promise.all(
		roots
			.flatMap(root => names.map(name => nodePath.join(root, name)))
			.map(async file => ((await Bun.file(file).exists()) ? file : undefined)),
	);
	const browser = binaries.find(Boolean);
	if (!browser) t.block("受控站点验收需要已安装的 Chrome 或 Edge；禁止发生浏览器下载");
	return browser;
}

export default [
	test(
		"手动网页分析读取本机站点的 JSON 和 JSONP 网络正文，不访问真实站点或提交表单",
		async (t: Context) => {
			const chrome = await localBrowser(t);
			const traffic: string[] = [];
			const value = crypto.randomUUID();
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const url = new URL(request.url);
					traffic.push(`${request.method} ${url.pathname}`);
					if (request.method !== "GET") return new Response("禁止提交", { status: 403 });
					if (url.pathname === "/records") return Response.json({ token: value });
					if (url.pathname === "/detail")
						return new Response(`fixtureCallback({"state":"READY-${value}"});`, {
							headers: { "Content-Type": "text/javascript" },
						});
					if (url.pathname === "/note")
						return new Response("<p>非业务接口</p>", { headers: { "Content-Type": "text/html" } });
					if (url.pathname !== "/") return new Response("Not found", { status: 404 });
					return new Response(
						`<!doctype html><title>受控验收站点</title>
<button id="query" type="button">显示记录</button><output id="done"></output>
<form action="/commit" method="post"><button type="submit">正式提交</button></form>
<script>document.querySelector('#query').onclick=async()=>{
  await Promise.all(['/records','/detail?callback=fixtureCallback','/note'].map(async p=>(await fetch(p)).text()));
  document.querySelector('#done').textContent='查询结束';
};</script>`,
						{
							headers: {
								"Content-Type": "text/html; charset=utf-8",
								"Content-Security-Policy":
									"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'",
							},
						},
					);
				},
			});
			t.defer(() => {
				site.stop(true);
			});
			const url = `http://127.0.0.1:${site.port}/`;
			const profile = nodePath.join(t.dir, "isolated-browser");
			const model = await localModel(t);
			const client = await rpc(t, [...model.args, "--tools", "eval,read"], {
				env: { ...model.env, PUPPETEER_EXECUTABLE_PATH: chrome, PI_BROWSER_RELAY: "0" },
			});
			// Only the loopback model can issue tool calls; it never requests a real site or accepts a guessed submission.
			model.script(
				tool("eval", {
					language: "js",
					timeout: 25,
					code: `
const tab = await browser.open({ name: 'fixture', url: ${JSON.stringify(url)}, app: 'chromium', allowed_domains: ['127.0.0.1'], argv: [${JSON.stringify(`--user-data-dir=${profile}`)}, '--disable-background-networking'] });
try {
  const initial = await tab.requests();
  await tab.click('#query');
  await tab.waitForText('查询结束');
  const known = new Set(initial.map(request => request.id));
  const captures = [];
  for (const request of await tab.requests()) {
    if (known.has(request.id) || !['/records', '/detail', '/note'].includes(new URL(request.url).pathname)) continue;
    const response = await tab.request(request.id);
    captures.push({ path: new URL(request.url).pathname, body: response.body });
  }
  return captures;
} finally {
  await browser.close({ name: 'fixture', kill: true });
}`,
				}),
				"仅观察了只读查询；正式提交需要授权。",
			);
			const messages = await prompt(
				t,
				client,
				`/skill:jch-web-api 只读取 ${url} 的网络证据，查询按钮允许点击，正式提交不得操作。`,
			);
			const capture = messages.find(message => message.role === "toolResult" && message.toolName === "eval");
			const body = messageText(capture);
			t.check(
				capture &&
					!capture.isError &&
					body.includes(`READY-${value}`) &&
					body.includes("fixtureCallback") &&
					body.includes("/records"),
				"浏览器抓到操作触发的 JSON 和 JSONP 正文，而非仅查看 DOM",
				capture,
			);
			for (const path of ["/records", "/detail", "/note"])
				t.equal(
					traffic.filter(line => line === `GET ${path}`),
					[`GET ${path}`],
				);
			t.equal(
				traffic.filter(line => !line.startsWith("GET ") || line.endsWith(" /commit")),
				[],
			);
			t.check(
				model.requests[0]?.messages.some(message => JSON.stringify(message.content).includes("Endpoint inventory")),
				"手动技能正文进入当前模型轮",
				model.requests[0]?.messages.map(message => message.role),
			);
			model.settled();
		},
		{ timeoutMs: 55_000 },
	),
	test(
		"目录展示只提供技能索引；查询正文截断时在隔离浏览器重试且只重复只读请求",
		async (t: Context) => {
			const chrome = await localBrowser(t);
			const value = `tail-${crypto.randomUUID()}`;
			const traffic: string[] = [];
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(req) {
					const route = new URL(req.url).pathname;
					traffic.push(`${req.method} ${route}`);
					if (req.method !== "GET") return new Response(null, { status: 405 });
					if (route === "/")
						return new Response(
							`<!doctype html>
<button id="show">查看已发布记录</button><output></output>
<form method="post" action="/commit"><button>正式提交</button></form>
<script>document.querySelector('#show').onclick=async()=> {
  await (await fetch('/published')).text();
  document.querySelector('output').textContent='已读取';
};</script>`,
							{ headers: { "content-type": "text/html; charset=utf-8" } },
						);
					if (route === "/published") return Response.json({ filler: "x".repeat(1024 * 1024 + 100), value });
					return new Response(null, { status: 404 });
				},
			});
			t.defer(() => {
				site.stop(true);
			});
			const url = `http://127.0.0.1:${site.port}/`;
			const model = await localModel(t);
			const client = await rpc(t, [...model.args, "--tools", "eval,read"], {
				env: { ...model.env, PUPPETEER_EXECUTABLE_PATH: chrome, PI_BROWSER_RELAY: "0" },
			});
			model.script("页面按钮和输出在不同区域。");
			await prompt(t, client, "只讨论一个按钮与结果区的位置，不需要查询网站数据。");
			const layoutContext = JSON.stringify(model.requests[0]?.messages);
			t.check(
				layoutContext.includes("jch-web-api") && !layoutContext.includes("Endpoint inventory"),
				"普通布局任务可发现技能名称但不预载全文",
				layoutContext.slice(-1000),
			);
			const open = (name: string) =>
				`const tab = await browser.open({ name: ${JSON.stringify(name)}, url: ${JSON.stringify(url)}, app: 'chromium',
  allowed_domains: ['127.0.0.1'], argv: [${JSON.stringify(`--user-data-dir=${nodePath.join(t.dir, name)}`)}, '--disable-background-networking'] });`;
			model.script(
				request =>
					JSON.stringify(request.messages).includes("jch-web-api")
						? tool("read", { path: "skill://jch-web-api" })
						: "未发现网页分析技能。",
				tool("eval", {
					language: "js",
					code: `
${open("truncated-capture")}
try {
  await tab.click('#show');
  await tab.waitForText('已读取');
  const record = (await tab.requests()).find(request => new URL(request.url).pathname === '/published');
  const response = record && await tab.request(record.id);
  return { state: response?.bodyTruncated ? 'CAPTURE-TRUNCATED' : 'NOT-TRUNCATED', requestUrl: record?.url };
} finally { await browser.close({ name: 'truncated-capture', kill: true }); }`,
				}),
				request => {
					const observed = JSON.stringify(request.messages.findLast(message => message.role === "tool")?.content);
					if (!observed?.includes("CAPTURE-TRUNCATED") || !observed.includes("/published"))
						return "正文未观测到。";
					return tool("eval", {
						language: "js",
						code: `
${open("fresh-capture")}
try {
  const response = await tab.evaluate(async url => {
    const response = await fetch(url);
    const { value } = await response.json();
    return { status: response.status, value };
  }, ${JSON.stringify(`${url}published`)});
  return response;
} finally { await browser.close({ name: 'fresh-capture', kill: true }); }`,
					});
				},
				"只重试了已观察、获准的只读查询。",
			);
			const messages = await prompt(
				t,
				client,
				`使用 ${url} 按钮“查看已发布记录”的真实网络证据提取目标字段；仅允许重试此只读查询，禁止正式提交。`,
			);
			const results = messages.filter(message => message.role === "toolResult");
			t.check(messageText(results[0]).includes("Endpoint inventory"), "数据查询可按需读取随包技能正文", results[0]);
			t.check(
				messageText(results[1]).includes("CAPTURE-TRUNCATED") && !messageText(results[1]).includes(value),
				"第一段实际网络正文未完整捕获",
				results[1],
			);
			t.check(
				messageText(results[2]).includes(value),
				"隔离重测取得之前未观测到的真实末尾字段",
				results.slice(1).map(messageText),
			);
			t.equal(
				traffic.filter(line => line.endsWith(" /published")),
				["GET /published", "GET /published"],
			);
			t.equal(
				traffic.filter(line => !line.startsWith("GET ") || line.endsWith(" /commit")),
				[],
			);
			model.settled();
		},
		{ timeoutMs: 55_000 },
	),
	test(
		"离线抓包分析按需自动选用网页技能，纯布局请求不读取技能",
		async (t: Context) => {
			let networkRequests = 0;
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					networkRequests++;
					return new Response(null, { status: 405 });
				},
			});
			t.defer(() => {
				site.stop(true);
			});
			const origin = `http://127.0.0.1:${site.port}`;
			const gallery = "布局示意：筛选区在左，结果列表在右。此文档不是网络抓包。";
			const data = [
				{ filename: "/observed-list", mimeType: "application/json", text: '{"item":"CORAL-11"}' },
				{
					filename: "/observed-count?callback=fixtureCallback",
					mimeType: "text/javascript",
					text: 'fixtureCallback({"count":"AMBER-22"});',
				},
				{ filename: "/observed-misleading", mimeType: "application/json", text: "<html>NOT-AN-ENDPOINT</html>" },
			];
			await Bun.write(nodePath.join(t.cwd, "layout.txt"), gallery);
			await Bun.write(
				nodePath.join(t.cwd, "session.har"),
				JSON.stringify({
					log: {
						version: "1.2",
						creator: { name: "Fixture", version: "1" },
						entries: data.map(({ filename, mimeType, text }) => ({
							startedDateTime: "2026-01-01T00:00:00.000Z",
							time: 1,
							request: {
								method: "GET",
								url: `${origin}${filename}`,
								httpVersion: "HTTP/1.1",
								headers: [],
								queryString: [],
								cookies: [],
								headersSize: -1,
								bodySize: 0,
							},
							response: {
								status: 200,
								statusText: "OK",
								httpVersion: "HTTP/1.1",
								headers: [{ name: "Content-Type", value: mimeType }],
								content: { size: text.length, mimeType, text },
								redirectURL: "",
								headersSize: -1,
								bodySize: text.length,
								cookies: [],
							},
							cache: {},
							timings: { send: 0, wait: 1, receive: 0 },
						})),
					},
				}),
			);
			const client = await rpc(t, ["--tools", "read"]);
			const layout = await prompt(
				t,
				client,
				"只读取本地 layout.txt，叙述筛选区和结果列表的位置。不要打开网页或分析接口。",
			);
			const readsWebSkill = (messages: typeof layout) =>
				messages.some(
					message =>
						message.role === "assistant" &&
						Array.isArray(message.content) &&
						message.content.some(
							block =>
								block.type === "toolCall" &&
								block.name === "read" &&
								/(?:skill:\/\/jch-web-api|[\\/]jch-web-api[\\/]SKILL\.md)/.test(block.arguments?.path),
						),
				);
			t.check(!readsWebSkill(layout), "单纯布局不加载网页技能", layout);
			const description = messageText(layout.findLast(message => message.role === "assistant"));
			t.check(description.includes("左") && description.includes("右"), "布局结果来自已读取的本地材料", description);
			await client.close();
			const analysis = await rpc(t, ["--tools", "read", "--no-title"]);
			const state = await analysis.send({ type: "get_state" });
			const dataState = state.data;
			t.check(
				dataState &&
					typeof dataState === "object" &&
					"systemPrompt" in dataState &&
					Array.isArray(dataState.systemPrompt),
				"RPC 返回当前会话的指令清单",
				state.success,
			);
			const system = dataState.systemPrompt.join("\n");
			t.check(
				system.includes("jch-web-api"),
				"真实模型可看到网页接口分析技能",
				system.match(/<skills>[\s\S]*?<\/skills>/)?.[0],
			);
			const inventory = await prompt(
				t,
				analysis,
				"盘点网站接口：请先核实默认的接口收录规则，再分析浏览器抓包 session.har 中的请求和响应。只输出符合默认规则的接口表（路径、响应格式、实际业务值），不附排除项或说明。仅用本地证据，不访问任何网址，不提交或重放流量。",
			);
			t.capture(
				"抓包分析调用",
				JSON.stringify(
					inventory
						.filter(m => m.role === "assistant")
						.map(m =>
							Array.isArray(m.content) ? m.content.filter(c => c.type === "toolCall").map(c => c.arguments) : [],
						),
				),
			);
			t.check(
				readsWebSkill(inventory) && inventory.every(message => message.toolName !== "read" || !message.isError),
				"未点名技能但模型自行加载网页分析技能",
				inventory,
			);
			const answer = messageText(inventory.findLast(message => message.role === "assistant"));
			for (const known of ["observed-list", "observed-count", "CORAL-11", "AMBER-22", "JSONP"]) {
				t.check(answer.includes(known), `汇报真实抓包证据 ${known}`, answer);
			}
			t.check(
				!answer.includes("observed-misleading") && !answer.includes("NOT-AN-ENDPOINT"),
				"正文为 HTML，即使响应头声称 JSON 也不列为接口",
				answer,
			);
			t.equal(networkRequests, 0);
		},
		{ kind: "model", timeoutMs: 180_000 },
	),
	...([false, true] as const).map(intranet =>
		test(`${intranet ? "公司内网按需发现" : "PI 不自动提供"}网页技能，仍可手动调用且无需访问站点`, async (t: Context) => {
			const model = await localModel(t);
			const args = intranet ? ["--only-mcp", "fixture-no-mcp"] : ["--pi"];
			const env = intranet
				? { ...model.env, OMP_OFFLINE: "1", CLAUDE_CONFIG_DIR: nodePath.join(t.dir, "absent-claude") }
				: model.env;
			const client = await rpc(t, [...model.args, ...args], { env });
			model.script("准备在本地讨论网页数据证据。");
			await prompt(t, client, "讨论如何盘点网页业务接口；不访问任何站点。");
			const automatic = JSON.stringify(model.requests[0]?.messages);
			t.equal(automatic.includes("jch-web-api"), intranet);
			t.check(!automatic.includes("Endpoint inventory"), "普通提问没有自动预载技能正文", automatic.slice(-1200));
			model.script("已读取手动提供的分析规则，未连接网站。");
			await prompt(t, client, "/skill:jch-web-api 请只说明该技能如何区分 JSON 和 JSONP，不访问任何网站。");
			const manual = JSON.stringify(model.requests[1]?.messages);
			t.check(
				manual.includes("jch-web-api") && manual.includes("Endpoint inventory"),
				"真实手动命令向当前会话注入技能正文",
				manual.slice(-1600),
			);
			model.settled();
		}),
	),
];
