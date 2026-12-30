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
const tab = await browser.open({
  name: 'fixture', url: ${JSON.stringify(url)}, app: ${JSON.stringify(chrome)},
  allowed_domains: ['127.0.0.1'],
  argv: [${JSON.stringify(`--user-data-dir=${profile}`)}, '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
});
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
			model.settled();
		},
		{ timeoutMs: 55_000 },
	),
	test(
		"离线抓包分析自动选用网页技能并汇报 JSON 和 JSONP 接口",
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
			const data = [
				{ filename: "/observed-list", mimeType: "application/json", text: '{"item":"CORAL-11"}' },
				{
					filename: "/observed-count?callback=fixtureCallback",
					mimeType: "text/javascript",
					text: 'fixtureCallback({"count":"AMBER-22"});',
				},
				{ filename: "/observed-misleading", mimeType: "application/json", text: "<html>NOT-AN-ENDPOINT</html>" },
			];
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
			const analysis = await rpc(t, ["--tools", "read", "--no-title"]);
			const inventory = await prompt(
				t,
				analysis,
				"盘点网站接口：请先核实默认的接口收录规则，再分析浏览器抓包 session.har 中的请求和响应。只输出符合默认规则的接口表（路径、响应格式、实际业务值），不附排除项或说明。仅用本地证据，不访问任何网址，不提交或重放流量。",
			);
			const readsWebSkill = inventory.some(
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
				readsWebSkill && inventory.every(message => message.toolName !== "read" || !message.isError),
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
];
