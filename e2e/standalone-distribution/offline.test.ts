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
		"公司内网拒绝独立版和插件的手动更新及检查，也不能强制在线覆盖插件",
		async (t: Context) => {
			const mock = mockRelease(t);
			const packageName = "standalone-e2e-plugin";
			const pluginRoot = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "plugins");
			const plugin = path.join(pluginRoot, "node_modules", packageName);
			await fs.mkdir(plugin, { recursive: true });
			const manifest = path.join(pluginRoot, "package.json");
			const installed = path.join(plugin, "package.json");
			const pin = JSON.stringify({ dependencies: { [packageName]: "1.0.0" } });
			const old = JSON.stringify({ name: packageName, version: "1.0.0", description: "installed fixture" });
			await Bun.write(manifest, pin);
			await Bun.write(installed, old);
			await Bun.write(path.join(pluginRoot, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(mock.local)}\n`);
			const env = { ...mock.env, OMP_OFFLINE: "1", PATH: t.cwd, PATHEXT: ".EXE" };

			for (const args of [
				["update"],
				["update", "--check"],
				["update", "--plugins"],
				["update", "--plugins", "--check"],
			]) {
				t.step(`公司内网执行 omp ${args.join(" ")}`);
				const result = await isolatedCli(t, args, env);
				t.check(
					result.code !== 0 && /cannot check for or install updates in offline mode/i.test(result.stderr),
					"更新入口以非零退出并解释公司内网限制",
					result,
				);
			}
			for (const args of [
				["plugin", "install", `${packageName}@2.0.0`],
				["install", `${packageName}@2.0.0`, "--force"],
			]) {
				t.step(`公司内网执行 omp ${args.join(" ")}`);
				const result = await isolatedCli(t, args, env);
				t.check(
					result.code !== 0 &&
						result.stderr.includes(
							`Cannot replace installed plugin "${packageName}" from an online source in offline mode`,
						),
					"拒绝在线覆盖已安装的插件，即使指定 --force",
					result,
				);
			}
			t.equal(mock.urls(), []);
			t.equal(await Bun.file(manifest).text(), pin);
			t.equal(await Bun.file(installed).text(), old);

			t.step("本地目录仍可以替换该插件");
			const local = path.join(t.cwd, "local-plugin");
			await fs.mkdir(local);
			await Bun.write(path.join(local, "package.json"), JSON.stringify({ name: packageName, version: "2.0.0" }));
			const linked = await isolatedCli(t, ["plugin", "install", "./local-plugin"], env);
			t.check(
				linked.code === 0 && linked.stdout.includes(`Linked ${packageName}`),
				"公司内网仍允许从本地目录替换",
				linked,
			);
			t.equal((await Bun.file(installed).json()).version, "2.0.0");
			t.equal(mock.urls(), []);
		},
		{ timeoutMs: 45_000 },
	),
];
