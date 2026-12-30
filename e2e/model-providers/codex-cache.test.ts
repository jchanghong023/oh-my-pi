import * as path from "node:path";
import { endpoint } from "../../packages/ai/test/fixtures/openai-responses-server";
import { command, prompt, result } from "../bounded-context-recovery/fixture";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { headless, settings } from "./fixtures";

export default [
	test("Codex 显式开启后跨会话共享缓存路由，不续接其他会话的回答", async (t: Context) => {
		const ws = endpoint();
		t.defer(() => ws.server.stop(true));
		const model = "gpt-6.3-astra";
		const provider = (baseUrl: string) => ({
			baseUrl,
			api: "openai-codex-responses",
			apiKey: "fixture-codex-key",
			models: [{ id: model, input: ["text"], contextWindow: 128000, maxTokens: 1024, preferWebsockets: true }],
		});
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({ providers: { socket: provider(ws.server.url.origin) } }),
		);
		await settings(t, { retry: { enabled: false }, providers: { cacheWarming: "off" } });
		const sessions = new Set<string>();
		const threads = new Set<string>();
		let sharedKey: string | undefined;
		function checkFirstTurn(headers: Headers, body: Record<string, unknown>) {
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
			sharedKey ??= turn.installation_id;
			t.check(sharedKey && sharedKey !== session, "共享标识独立于会话编号", sharedKey);
			t.equal(headers.get("session-id"), sharedKey);
			t.equal(body.prompt_cache_key, sharedKey);
		}
		t.step("启用共享缓存后，新建独立会话再次提问");
		const enabled = { OMP_CODEX_SHARED_CACHE: "1" };
		const client = await rpc(t, [...headless, "--no-tools", "--model", `socket/${model}`], {
			env: { ...enabled, PI_CODEX_WEBSOCKET: "1" },
		});
		for (const id of ["first", "after-new"]) {
			if (id === "after-new") await command(t, client, { type: "new_session" });
			await prompt(t, client, id, "hello");
			await result(t, client, id);
			const frame = ws.requests.at(-1);
			t.check(frame, "请求由 WebSocket 送达", client.events);
			checkFirstTurn(ws.upgrades[frame.connection - 1].headers, frame.body);
		}
		await client.close();
	}),
];
