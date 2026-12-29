import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { guardedContext, isolatedCli, mockRelease } from "./fixture";

export default [
	test("普通启动进入可用会话，不自动查询独立版更新", async (t: Context) => {
		const mock = mockRelease(t);
		const env = { ...mock.env, PATH: t.cwd, PATHEXT: ".EXE" };
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await fs.mkdir(agent, { recursive: true });
		await Bun.write(
			path.join(agent, "models.yml"),
			JSON.stringify({
				providers: {
					localfixture: {
						baseUrl: `${mock.local}v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: "startup", name: "Isolated Startup Fixture", reasoning: false }],
					},
				},
			}),
		);
		const client = await rpc(guardedContext(t, env), [
			"--no-session",
			"--no-extensions",
			"--no-rules",
			"--model",
			"localfixture/startup",
		]);
		const state = await client.send({ type: "get_state" });
		t.check(
			state.success === true && state.command === "get_state",
			"普通模式独立进程已完成启动并返回会话状态",
			state,
		);
		await client.close();
		t.equal(
			mock.urls().filter(url => url.includes("/-/releases") || url.endsWith("/omp.exe")),
			[],
		);
	}),
	test(
		"公司内网拒绝独立版主程序的手动更新及检查",
		async (t: Context) => {
			const mock = mockRelease(t);
			const env = { ...mock.env, OMP_OFFLINE: "1", PATH: t.cwd, PATHEXT: ".EXE" };

			for (const args of [["update"], ["update", "--check"]]) {
				t.step(`公司内网执行 omp ${args.join(" ")}`);
				const result = await isolatedCli(t, args, env);
				t.check(
					result.code !== 0 && /cannot check for or install updates in offline mode/i.test(result.stderr),
					"更新入口以非零退出并解释公司内网限制",
					result,
				);
			}
			t.equal(mock.urls(), []);
		},
		{ timeoutMs: 45_000 },
	),
];
