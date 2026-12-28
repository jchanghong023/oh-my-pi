import * as path from "node:path";
import { type Context, test } from "../helpers/suite";

export default ["active", "exited"].map(mode =>
	test(`打印模式恢复 ${mode} Vibe 后仍向原服务提交新问题`, async (t: Context) => {
		const requests: { path: string; body: string }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return new Response(null, { status: 404 });
				requests.push({ path: new URL(req.url).pathname, body: await req.text() });
				return Response.json({ error: { message: "Loopback provider" } }, { status: 400 });
			},
		});
		t.defer(() => server.stop(true));
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		const provider = (name: string) => ({
			baseUrl: `${server.url.origin}/${name}/v1`,
			api: "openai-completions",
			auth: "none",
			models: [
				{
					id: "saved-model",
					name: "saved-model",
					reasoning: false,
					input: ["text"],
					contextWindow: 131072,
					maxTokens: 1024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		await Bun.write(
			path.join(agent, "models.yml"),
			JSON.stringify({ providers: { local: provider("local"), other: provider("other") } }),
		);
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "other/saved-model" },
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		const timestamp = "2026-06-01T00:00:00.000Z";
		const saved = path.join(t.cwd, "saved.jsonl");
		const entries = [
			{ type: "session", version: 3, id: "saved", cwd: t.cwd },
			{ type: "model_change", id: "model", parentId: null, model: "local/saved-model", role: "default" },
			{
				type: "message",
				id: "user",
				parentId: "model",
				message: { role: "user", content: "Remember ZEBRA-42.", timestamp: Date.parse(timestamp) },
			},
			{
				type: "message",
				id: "assistant",
				parentId: "user",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Noted." }],
					api: "openai-completions",
					provider: "local",
					model: "saved-model",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.parse(timestamp),
				},
			},
			{ type: "mode_change", id: "work-mode", parentId: "assistant", mode: "vibe" },
		];
		if (mode === "exited")
			entries.push({ type: "mode_change", id: "mode-exit", parentId: "work-mode", mode: "none" });
		await Bun.write(saved, entries.map(entry => JSON.stringify({ ...entry, timestamp })).join("\n") + "\n");
		t.step("恢复历史记录并触发一次受控的提供商拒绝");
		const result = await t.cli([
			"--no-title",
			"--no-lsp",
			"--no-extensions",
			"--resume",
			saved,
			"--print",
			"Continue.",
		]);
		t.equal(
			requests.map(r => r.path),
			["/local/v1/chat/completions"],
		);
		for (const text of ["Remember ZEBRA-42.", "Continue."])
			t.check(requests[0].body.includes(text), `请求包含 ${text}`, requests[0].body);
		t.check(result.code !== 0, "拒绝后退出失败", result);
	}),
);
