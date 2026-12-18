import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { probeDaemon, closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import { stableBrowserUserDataDir } from "../../src/tools/browser/relay/chromium-profiles";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import * as discovery from "@oh-my-pi/pi-coding-agent/tools/browser/chrome-native-discovery";
import {
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	privateTargetId,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, releaseNativeChrome } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { getTab, releaseTabsForOwner } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

async function browserDaemon(endpoint: string) {
	const harness = await IsolatedDaemon.create();
	try {
		const root = harness.dir;
		const locations = { home: root, configHome: root, localAppData: root };
		const file = path.join(stableBrowserUserDataDir("chrome-native", locations)!, "DevToolsActivePort");
		const publish = async (address: string) => {
			const { port, pathname } = new URL(address);
			await Bun.write(file, `${port}\n${pathname}`);
		};
		await publish(endpoint);
		const { cmd, cwd } = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
		const child = Bun.spawn(cmd, {
			cwd,
			env: { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root },
			stderr: "inherit",
			stdout: "ignore",
		});
		harness.track(child.pid);
		const probe = await waitFor(() => probeDaemon(), "native browser daemon");
		probe.close();
		await daemonClient();
		return { publish, [Symbol.asyncDispose]: () => harness.dispose() };
	} catch (error) {
		await harness.dispose();
		throw error;
	}
}

it("shares a pending Chrome prompt, cancels only the leaving request and never re-prompts after rejection", async () => {
	const request = Promise.withResolvers<void>();
	const refuse = Promise.withResolvers<void>();
	let prompts = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			prompts++;
			request.resolve();
			await refuse.promise;
			return new Response(null, { status: 403 });
		},
	});
	const ownerId = crypto.randomUUID();
	const endpoint = `ws://127.0.0.1:${server.port}/devtools/browser/secret`;
	await using _daemon = await browserDaemon(endpoint);
	const sibling = crypto.randomUUID();
	const reuseOwner = crypto.randomUUID();
	const open = (signal?: AbortSignal, retry = false, owner = ownerId) =>
		acquireBrowser(
			{ kind: "connected", cdpUrl: "chrome-native", native: { ownerId: owner, endpoint, retry } },
			{ cwd: process.cwd(), signal },
		);
	try {
		// The no-computer probe must not open a socket: Edge can leave a dialog even after that socket closes.
		const reuse = acquireBrowser(
			{
				kind: "connected",
				cdpUrl: "chrome-native",
				native: { ownerId: reuseOwner, endpoint, retry: true, reuseOnly: true },
			},
			{ cwd: process.cwd() },
		);
		expect(await rejectionOf(reuse)).toBeInstanceOf(Error);
		expect(prompts).toBe(0);
		const controller = new AbortController();
		const first = open(controller.signal);
		const second = open(undefined, false, sibling);
		await request.promise;
		const client = await daemonClient();
		await waitFor(
			async () =>
				(await client.request({ op: "list", kind: "native-browser" })).units.some(unit => unit.leases === 2),
			"both clients awaiting authorization",
		);
		controller.abort();
		expect(await rejectionOf(first)).toBeInstanceOf(Error);
		refuse.resolve();
		expect(String(await rejectionOf(second))).toContain("chrome://inspect");
		expect(String(await rejectionOf(open()))).toContain("重新连接");
		expect(prompts).toBe(1);
		expect(String(await rejectionOf(open(undefined, true)))).toContain("chrome://inspect");
		expect(prompts).toBe(2);
	} finally {
		refuse.resolve();
		releaseNativeChrome(sibling);
		releaseNativeChrome(reuseOwner);
		releaseNativeChrome(ownerId);
	}
});

it("does not act on late approval after the last caller cancels", async () => {
	const requested = Promise.withResolvers<void>();
	const allow = Promise.withResolvers<void>();
	let commands = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req, server) {
			requested.resolve();
			await allow.promise;
			if (!server.upgrade(req)) return new Response(null, { status: 400 });
		},
		websocket: {
			message() {
				commands++;
			},
		},
	});
	const ownerId = crypto.randomUUID();
	const kind = {
		kind: "connected",
		cdpUrl: "chrome-native",
		native: { ownerId, endpoint: `ws://127.0.0.1:${server.port}/devtools/browser/test`, retry: false },
	} as const;
	try {
		const controller = new AbortController();
		await using _daemon = await browserDaemon(kind.native.endpoint);
		const attempt = acquireBrowser(kind, { cwd: process.cwd(), signal: controller.signal });
		await requested.promise;
		controller.abort();
		expect(await rejectionOf(attempt)).toBeInstanceOf(Error);
		allow.resolve();
		expect(String(await rejectionOf(acquireBrowser(kind, { cwd: process.cwd() })))).toContain("重新连接");
		expect(commands).toBe(0);
	} finally {
		allow.resolve();
		releaseNativeChrome(ownerId);
		server.stop(true);
	}
});

it("does not reopen a timed-out permission request when Chrome publishes another path on the same port", async () => {
	const requested = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	let requests = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			requests++;
			requested.resolve();
			await answer.promise;
			return new Response(null, { status: 403 });
		},
	});
	const ownerId = crypto.randomUUID();
	const connect = (path: string, retry: boolean, signal?: AbortSignal) =>
		acquireBrowser(
			{
				kind: "connected",
				cdpUrl: "chrome-native",
				native: { ownerId, endpoint: `ws://127.0.0.1:${server.port}/devtools/browser/${path}`, retry },
			},
			{ cwd: process.cwd(), signal },
		);
	try {
		const base = `ws://127.0.0.1:${server.port}/devtools/browser/`;
		await using daemon = await browserDaemon(base + "original");
		const timeout = AbortSignal.timeout(500);
		const first = rejectionOf(connect("original", false, timeout));
		await requested.promise;
		await first;
		expect(timeout.aborted).toBe(true);
		answer.resolve();
		await daemon.publish(base + "restarted");
		const refusal = String(await rejectionOf(connect("restarted", false)));
		expect(refusal).toContain("重新连接");
		expect(refusal).not.toContain("/devtools/browser/");
		expect(requests).toBe(1);
		const retry = String(await rejectionOf(connect("restarted", true)));
		expect(retry).not.toContain("/devtools/browser/");
		expect(requests).toBe(2);
	} finally {
		answer.resolve();
		releaseNativeChrome(ownerId);
		server.stop(true);
	}
});

it.skipIf(!(await chromiumAvailable()))(
	"one authorized connection serves concurrent workers, exact adoption and reopening after zero tabs",
	async () => {
		const launched = await launchHeadlessBrowser({ headless: true });
		await using _daemon = await browserDaemon(launched.wsEndpoint);
		const discover = spyOn(discovery, "discoverNativeBrowser").mockResolvedValue({
			app: "chrome-native",
			endpoint: launched.wsEndpoint,
		});
		const owner = crypto.randomUUID();
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getEvalKernelOwnerId: () => owner,
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.relay": false,
				"browser.cmux": false,
				"browser.tern": false,
			}),
		};
		const prelude = createBrowserPrelude(session);
		const prompts: string[] = [];
		const call = async (action: string, params: Record<string, unknown> = {}) =>
			(
				await prelude.invoke(
					{ action, ...params },
					{ session, toolCallId: owner, print: message => prompts.push(message) },
				)
			).details;
		const url = `data:text/html,<title>${owner}</title><input><button onclick="document.title=document.querySelector('input').value">OK</button>`;
		try {
			const original = await launched.browser.newPage();
			await original.goto(url);
			const id = privateTargetId(original.target());
			const [listing] = await Promise.all([call("targets"), call("targets")]);
			expect(listing).toMatchObject({
				value: expect.arrayContaining([expect.objectContaining({ target: id, title: owner })]),
			});
			const traditional = `http://${new URL(launched.wsEndpoint).host}`;
			expect(await call("targets", { app: traditional })).toMatchObject({
				value: expect.arrayContaining([expect.objectContaining({ url: original.url() })]),
			});
			await call("open", { name: owner, app: "chromium", url: "about:blank" });
			expect(getTab(owner)?.kindTag).toBe("headless");
			await call("close", { name: owner, kill: true });
			const names = [`${owner}-1`, `${owner}-2`];
			await Promise.all([call("open", { name: names[0], target: id }), call("open", { name: names[1], url })]);
			expect(String(await rejectionOf(call("open", { name: owner, target: owner })))).toContain("2 Chrome pages");
			await Promise.all(
				names.map(async name => {
					const result = await call("run", {
						name,
						code: `await tab.fill('input','${name}');await tab.click('button');return await tab.title()`,
					});
					expect(result).toMatchObject({ value: name });
				}),
			);
			await call("close", { all: true, kill: true });
			expect(await original.title()).toBe(names[0]);
			await call("open", { name: owner, target: id });
			expect(getTab(owner)?.targetId).toBe(id);
			expect(prompts.filter(message => message.includes("远程调试"))).toHaveLength(1);
			const active = getTab(owner);
			if (active?.backend !== "worker") throw new Error("Expected an attached page");
			await call("close", { name: owner });
			await original.close();
			expect(String(await rejectionOf(call("open", { name: owner, target: id })))).toContain("0 Chrome pages");
			await active.browser.browser.disconnect();
			expect(String(await rejectionOf(call("targets")))).toContain("重新连接");
			expect(prompts.filter(message => message.includes("远程调试"))).toHaveLength(1);
			await call("targets", { app: "chrome-native" });
			expect(prompts.filter(message => message.includes("远程调试"))).toHaveLength(1);
			releaseNativeChrome(owner);
			await closeDaemonClient();
			await call("targets");
			expect(prompts.filter(message => message.includes("远程调试"))).toHaveLength(1);
			expect(launched.browser.connected).toBe(true);
		} finally {
			discover.mockRestore();
			await releaseTabsForOwner(owner, { kill: true });
			releaseNativeChrome(owner);
			await closeLaunchedBrowser(launched);
		}
	},
	30000,
);

it.skipIf(!(await chromiumAvailable()))(
	"analyzes local traffic and saves recorded responses through native and traditional CDP",
	async () => {
		await using dir = await TempDir.create("omp-web-api-");
		const launched = await launchHeadlessBrowser({ headless: true });
		const owner = crypto.randomUUID();
		const session: ToolSession = {
			cwd: dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getEvalKernelOwnerId: () => owner,
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.relay": false,
				"browser.cmux": false,
				"browser.tern": false,
			}),
		};
		const prelude = createBrowserPrelude(session);
		const call = async (action: string, name: string, params: Record<string, unknown> = {}) =>
			(await prelude.invoke({ action, name, ...params }, { session, toolCallId: owner, print: () => {} })).details;
		const large = `${"x".repeat(1024 * 1024)}\n尾部\n`;
		const binary = Uint8Array.of(0, 255, 0x80, 0xc0, 13, 10, 0, 254);
		const first = '{ "group": "first" }';
		const form = "label=one+two%2B%2F&tag=a&tag=b";
		try {
			await using _daemon = await browserDaemon(launched.wsEndpoint);
			const discover = spyOn(discovery, "discoverNativeBrowser").mockResolvedValue({
				app: "chrome-native",
				endpoint: launched.wsEndpoint,
			});
			try {
				const cdp = `http://${new URL(launched.wsEndpoint).host}`;
				for (const [backend, app] of [
					["native", "chrome-native"],
					["traditional", cdp],
				] as const) {
					const name = `${owner}-${backend}`;
					const run = (code: string) => call("run", name, { code });
					const cookie = `session=${crypto.randomUUID()}`;
					const calls: string[][] = [];
					using server = Bun.serve({
						hostname: "127.0.0.1",
						port: 0,
						async fetch(request) {
							const endpoint = new URL(request.url).pathname;
							const body = await request.text();
							calls.push([request.method, endpoint, body]);
							switch (`${request.method} ${endpoint}`) {
								case "GET /":
									return new Response(
										`<!doctype html><link rel="icon" href="data:,"><body>
											<div>Stale page estimate: 999</div>
											<button id="search">Read first group</button><output></output>
											<form method="post" action="/commit"><button>Submit changes</button></form>
											<script>
												fetch('/api/bootstrap').then(r => r.json()).then(() => {
													document.body.dataset.ready = 'true';
												});
												document.querySelector('#search').onclick = async () => {
													const response = await fetch('/api/query', {
														method: 'POST',
														headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-first' },
														body: ${JSON.stringify(first)},
													});
													document.querySelector('output').value = (await response.json()).count;
													document.body.dataset.searched = 'true';
												};
											</script>`,
										{ headers: { "content-type": "text/html", "set-cookie": `${cookie}; HttpOnly; Path=/` } },
									);
								case "GET /api/bootstrap":
									return Response.json({ count: 5 });
								case "POST /api/query": {
									if (request.headers.get("cookie") !== cookie) return new Response(null, { status: 401 });
									const headers = { "set-cookie": `${cookie}; HttpOnly; Path=/` };
									switch (JSON.parse(body).group) {
										case "first":
											return Response.json({ count: 7 }, { headers });
										case "next":
											return Response.json({ count: 11 }, { headers });
									}
									break;
								}
								case "GET /api/large":
									return new Response(large, { headers: { "content-type": "text/plain; charset=utf-8" } });
								case "POST /api/export":
									if (request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
										return new Response(binary, { headers: { "content-type": "application/octet-stream" } });
									}
									break;
							}
							return new Response(null, { status: 404 });
						},
					});
					await call("open", name, { app, url: "about:blank" });
					expect(
						await run(`
						await tab.goto(${JSON.stringify(server.url.href)});
						await tab.waitForSelector('[data-ready]', { timeout: 5000 });
						const [bootstrap] = await tab.requests({ filter: '/api/bootstrap' });
						const before = await tab.requests({ filter: '/api/query' });
						const initial = JSON.parse((await tab.request(bootstrap.id)).body);
						await tab.click('#search');
						await tab.waitForSelector('[data-searched]', { timeout: 5000 });
						const [query] = await tab.requests({ filter: '/api/query' });
						const ordinary = await tab.request(query.id);
						const withPost = await tab.request(query.id, { postData: true });
						const criteria = JSON.parse(withPost.postData);
						await tab.evaluate(async (url, method, group) => {
							const response = await fetch(url, {
								method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ group }),
							});
							await response.json();
						}, query.url, query.method, criteria.group === 'first' ? 'next' : criteria.group);
						const [extra] = (await tab.requests({ filter: '/api/query' })).filter(record => record.seq > query.seq);
						return {
							initial, before, query, ordinary, withPost,
							defaultExposesPost: Object.hasOwn(query, 'postData') || Object.hasOwn(ordinary, 'postData'),
							extra: JSON.parse((await tab.request(extra.id)).body),
							unobserved: await tab.requests({ filter: '/commit' }),
						};
					`),
					).toMatchObject({
						value: {
							initial: { count: 5 },
							before: [],
							query: { requestHeaders: { authorization: "[redacted]" } },
							ordinary: { body: '{"count":7}', requestHeaders: { authorization: "[redacted]" } },
							withPost: {
								body: '{"count":7}',
								postData: first,
								requestHeaders: { authorization: "[redacted]" },
								responseHeaders: { "set-cookie": "[redacted]" },
							},
							defaultExposesPost: false,
							extra: { count: 11 },
							unobserved: [],
						},
					});
					const textName = `${backend}.txt`;
					const binaryName = `${backend}.bin`;
					expect(
						await run(`
						await tab.evaluate(async () => {
							await (await fetch('/api/large')).text();
							await (await fetch('/api/export', {
								method: 'POST', body: new URLSearchParams([['label', 'one two+/'], ['tag', 'a'], ['tag', 'b']]),
							})).arrayBuffer();
						});
						const [large] = await tab.requests({ filter: '/api/large' });
						const [binary] = await tab.requests({ filter: '/api/export' });
						const preview = await tab.request(large.id, { postData: true });
						const textSaved = await tab.request(large.id, { saveTo: ${JSON.stringify(textName)} });
						const binarySaved = await tab.request(binary.id, { saveTo: ${JSON.stringify(binaryName)}, postData: true });
						return {
							previewLength: preview.body.length, truncated: preview.bodyTruncated,
							noPostData: !Object.hasOwn(preview, 'postData') && !Object.hasOwn(preview, 'postDataUnavailable'),
							returnedBody: Object.hasOwn(textSaved, 'body') || Object.hasOwn(binarySaved, 'body'),
							textSaved, binarySaved,
						};
					`),
					).toMatchObject({
						value: {
							previewLength: 1024 * 1024,
							truncated: true,
							noPostData: true,
							returnedBody: false,
							textSaved: { path: dir.join(textName), bytes: Buffer.byteLength(large) },
							binarySaved: { path: dir.join(binaryName), bytes: binary.length, postData: form },
						},
					});
					expect(await Bun.file(dir.join(textName)).text()).toBe(large);
					expect(await Bun.file(dir.join(binaryName)).bytes()).toEqual(binary);
					expect(
						await run(`
						const [query] = await tab.requests({ filter: '/api/query' });
						const client = page._client();
						await client.send('Network.disable');
						const missing = await tab.request(query.id, { postData: true });
						await tab.clearRequests();
						const expired = await tab.request(query.id, { saveTo: 'expired.txt' }).catch(e => e.message);
						return { unavailable: missing.postDataUnavailable, expired };
					`),
					).toMatchObject({
						value: { unavailable: true, expired: expect.stringContaining("Unknown browser request id") },
					});
					expect(await Bun.file(dir.join("expired.txt")).exists()).toBe(false);
					expect(calls).toEqual([
						["GET", "/", ""],
						["GET", "/api/bootstrap", ""],
						["POST", "/api/query", first],
						["POST", "/api/query", '{"group":"next"}'],
						["GET", "/api/large", ""],
						["POST", "/api/export", form],
					]);
					await call("close", name, { kill: true });
				}
			} finally {
				discover.mockRestore();
				try {
					await releaseTabsForOwner(owner, { kill: true });
				} finally {
					releaseNativeChrome(owner);
				}
			}
		} finally {
			await closeLaunchedBrowser(launched);
		}
	},
	30000,
);
