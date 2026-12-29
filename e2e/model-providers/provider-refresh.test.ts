import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { fence, modelArgs, service } from "./fixtures";

export default [
	test("F5 刷新所选服务商的命令凭据和模型列表，不额外探测接口类型", async (t: Context) => {
		const server = service(t, wire => {
			if (wire.path !== "/tenant/v1/models") return new Response(null, { status: 404 });
			const id = wire.auth === "Bearer fixture-new" ? "fixture-after-refresh" : "fixture-before-refresh";
			return Response.json({ object: "list", data: [{ id, object: "model", owned_by: "vllm" }] });
		});
		const env = await fence(t, server.origin);
		const key = path.join(t.cwd, "fixture-key.ts");
		await Bun.write(key, 'console.log("fixture-old");');
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({
				providers: {
					"aaa-fixture": {
						api: "openai-completions",
						baseUrl: `${server.origin}/tenant/v1`,
						apiKey: `!"${process.execPath}" "${key}"`,
						authHeader: true,
						discovery: { type: "openai-models-list" },
						models: [{ id: "fixture-start" }],
					},
				},
			}),
		);
		const ui = await terminal(t, [...modelArgs, "--model", "aaa-fixture/fixture-start"], {
			env,
			cols: 140,
			rows: 38,
		});
		await ui.wait("fixture-start");
		await ui.type("/model");
		await ui.keys("enter");
		await ui.wait("All models");
		await ui.keys("left");
		await ui.keys("down");
		await ui.wait("fixture-before-refresh", 8000);
		t.check(
			server.requests.some(r => r.auth === "Bearer fixture-old"),
			"首次加载使用原凭据",
			server.requests.map(r => r.path),
		);
		await Bun.write(key, 'console.log("fixture-new");');
		await ui.keys("f5");
		await ui.wait("fixture-after-refresh", 8000);
		const refreshed = server.requests.filter(r => r.auth === "Bearer fixture-new");
		t.equal(
			refreshed.map(r => `${r.method} ${r.path}`),
			["GET /tenant/v1/models"],
		);
	}),
];
