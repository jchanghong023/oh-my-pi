import * as path from "node:path";
import { endpoint, sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { command, prompt, result } from "../bounded-context-recovery/fixture";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { headless, modelArgs, service, settings } from "./fixtures";

export default [
	test("Codex 仅在显式开启时跨会话、重启和并发进程共享缓存路由，不续接其他会话的回答", async (t: Context) => {
		const ws = endpoint();
		t.defer(() => ws.server.stop(true));
		const http = service(t, () => sse(textEvents("HTTP", "resp_http")));
		const model = "gpt-6.3-astra";
		const provider = (baseUrl: string) => ({
			baseUrl,
			api: "openai-codex-responses",
			apiKey: "fixture-codex-key",
			models: [{ id: model, input: ["text"], contextWindow: 128000, maxTokens: 1024, preferWebsockets: true }],
		});
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({ providers: { socket: provider(ws.server.url.origin), stream: provider(http.origin) } }),
		);
		await settings(t, { retry: { enabled: false }, providers: { cacheWarming: "off" } });
		const sessions = new Set<string>();
		const threads = new Set<string>();
		let sharedKey: string | undefined;
		function checkFirstTurn(headers: Headers, body: Record<string, unknown>, mode: "default" | "shared" | "none") {
			const metadata = body.client_metadata as Record<string, string>;
			const turn = JSON.parse(metadata["x-codex-turn-metadata"]) as Record<string, string>;
			const session = turn.session_id;
			t.check(session && !sessions.has(session), "新会话有独立编号", session);
			t.check(turn.thread_id && !threads.has(turn.thread_id), "新会话有独立线程", turn.thread_id);
			sessions.add(session);
			threads.add(turn.thread_id);
			t.equal(headers.get("x-client-request-id"), session);
			t.equal(headers.get("thread-id"), turn.thread_id);
			t.equal(body.previous_response_id, undefined);
			t.check(!JSON.stringify(body.input).includes('"role":"assistant"'), "首轮未发送前一会话的回答", session);
			if (mode === "shared") {
				sharedKey ??= turn.installation_id;
				t.check(sharedKey && sharedKey !== session, "共享标识独立于会话编号", sharedKey);
			}
			const route = mode === "shared" ? sharedKey : session;
			t.equal(headers.get("session-id"), route);
			t.equal(body.prompt_cache_key, mode === "none" ? undefined : route);
		}

		async function printHello(env: Record<string, string>) {
			const run = await t.cli([...modelArgs, "--model", `stream/${model}`, "-p", "hello"], {
				env: { PI_CODEX_WEBSOCKET: "0", PI_REQUEST_COMPRESSION: "0", ...env },
			});
			t.check(run.code === 0 && run.stdout.includes("HTTP"), "Codex HTTP 正常回答", run);
		}
		t.step("不设置开关时按会话路由");
		await printHello({});
		checkFirstTurn(http.requests[0].headers, http.requests[0].body, "default");

		t.step("WebSocket 删除并新建会话后再次发送 hello");
		const enabled = { OMP_CODEX_SHARED_CACHE: "1" };
		const client = await rpc(t, [...headless, "--no-tools", "--model", `socket/${model}`], {
			env: { ...enabled, PI_CODEX_WEBSOCKET: "1" },
		});
		for (const id of ["first", "after-delete", "after-new"]) {
			if (id === "after-delete") {
				await prompt(t, client, "delete", "/session delete");
				await t.wait(() => client.events.some(e => e.type === "prompt_result" && e.id === "delete"), "删除完成");
			} else if (id === "after-new") await command(t, client, { type: "new_session" });
			await prompt(t, client, id, "hello");
			await result(t, client, id);
			const frame = ws.requests.at(-1);
			t.check(frame, "请求由 WebSocket 送达", client.events);
			checkFirstTurn(ws.upgrades[frame.connection - 1].headers, frame.body, "shared");
		}
		await client.close();

		t.step("重启后两个并发进程仍使用相同缓存标识");
		await Promise.all([printHello(enabled), printHello(enabled)]);
		t.equal(http.requests.length, 3);
		for (const request of http.requests.slice(1)) checkFirstTurn(request.headers, request.body, "shared");

		t.step("关闭开关恢复默认路由；显式禁用缓存不发送缓存键");
		await printHello({ OMP_CODEX_SHARED_CACHE: "0" });
		checkFirstTurn(http.requests[3].headers, http.requests[3].body, "default");
		await printHello({ ...enabled, PI_CACHE_RETENTION: "none" });
		checkFirstTurn(http.requests[4].headers, http.requests[4].body, "none");
	}),
];
