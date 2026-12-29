import { Database } from "bun:sqlite";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";

export default [
	test("共享登录服务可迁移和管理 CodeAgent 工号，但不公开或管理设备绑定账号", async (t: Context) => {
		const env = { ...t.env, OMP_PROFILE: "" };
		const local = { type: "api_key", key: crypto.randomUUID() };
		const ordinary = { type: "api_key", key: crypto.randomUUID() };
		t.secret(local.key);
		t.secret(ordinary.key);
		t.step("通过 auth import 写入本例独占的测试账号");
		const credentials = [
			{ provider: "google-ai-ultra", credential: local },
			{ provider: "anthropic", credential: ordinary },
		];
		t.equal(
			(await t.cli(["auth", "import", "-"], { env, stdin: JSON.stringify({ version: 1, credentials }) })).code,
			0,
		);
		t.step("未配置登录服务的另一个工作环境没有这些本地账号");
		const other = await t.cli(["auth", "export"], { env: { ...env, OMP_PROFILE: "work" } });
		t.equal(other.code, 0);
		t.equal(JSON.parse(other.stdout).credentials, []);
		// The protected row is intentionally absent from the public snapshot. Use only its persisted ID.
		const db = new Database(path.join(t.env.OMP_CONFIG_ROOT, "agent", "agent.db"), { readonly: true });
		let id: number;
		try {
			const row = db
				.query<{ id: number }, []>("SELECT id FROM auth_credentials WHERE provider='google-ai-ultra'")
				.get();
			t.check(row, "设备绑定账号已保存", row);
			id = row.id;
		} finally {
			db.close();
		}
		t.step("启动仅监听本机的共享登录服务");
		const broker = Bun.spawn(t.cliArgs(["auth-broker", "serve", "--bind=127.0.0.1:0", "--no-extensions"]), {
			cwd: t.cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			signal: t.signal,
		});
		let log = "";
		const output = [broker.stdout, broker.stderr].map(async stream => {
			for await (const chunk of stream) log += Bun.stripANSI(new TextDecoder().decode(chunk));
		});
		t.defer(async () => {
			if (broker.exitCode === null) broker.kill();
			await broker.exited;
			await Promise.all(output);
		});
		const address = /http:\/\/127\.0\.0\.1:\d+/;
		await t.wait(() => address.test(log) || broker.exitCode !== null, "登录服务公布回环地址", 10000);
		const origin = log.match(address)?.[0];
		t.check(origin, "登录服务监听回环端口", log);
		const token = (await Bun.file(path.join(t.env.OMP_CONFIG_ROOT, "auth-broker.token")).text()).trim();
		t.secret(token);
		const request = (route: string, method = "GET", body?: unknown) =>
			fetch(`${origin}/v1/${route}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: t.signal,
				redirect: "error",
				proxy: false,
			});
		t.step("从独立工作环境迁移测试工号，另一客户端可读取共享账号");
		const employee = { type: "api_key", key: crypto.randomUUID(), source: "login" };
		t.secret(employee.key);
		const work = { ...env, OMP_PROFILE: "work" };
		const imported = await t.cli(["auth", "import", "-"], {
			env: work,
			stdin: JSON.stringify({ version: 1, credentials: [{ provider: "codeagent", credential: employee }] }),
		});
		t.equal(imported.code, 0);
		const migrated = await t.cli(["auth-broker", "migrate", "--from-local"], {
			env: { ...work, OMP_AUTH_BROKER_URL: origin, OMP_AUTH_BROKER_TOKEN: token },
		});
		t.check(migrated.code === 0, "迁移工号成功", migrated);
		const response = await request("snapshot");
		t.equal(response.status, 200);
		const snapshot = (await response.json()) as {
			credentials: { id: number; provider: string; credential: { key: string } }[];
		};
		t.equal(snapshot.credentials.map(c => c.provider).sort(), ["anthropic", "codeagent"]);
		const shared = snapshot.credentials.find(c => c.provider === "codeagent");
		t.check(shared && shared.credential.key === employee.key, "共享工号与迁移前一致", snapshot);
		const scope = { providerKey: "google-ai-ultra:api_key", blockScope: "test" };
		for (const [route, method, body] of [
			["block", "POST", { ...scope, blockedUntilMs: Date.now() + 60000 }],
			["block", "DELETE", scope],
			["blocks", "DELETE", undefined],
			["disable-if-matches", "POST", { cause: "disabled", expectedData: JSON.stringify(local) }],
			["disable", "POST", { cause: "disabled" }],
		] as const) {
			t.step(`${method} ${route} 不得操作本机账号`);
			const result = await request(`credential/${id}/${route}`, method, body);
			t.equal(result.status, 404);
			await result.body?.cancel();
		}
		t.step("通过登录服务禁用共享工号，其余账号仍可使用");
		const disabled = await request(`credential/${shared.id}/disable`, "POST", { cause: "disabled" });
		t.equal(await disabled.json(), { ok: true });
		const remaining = await t.cli(["auth", "export"], { env });
		t.equal(remaining.code, 0);
		const active = JSON.parse(remaining.stdout).credentials as typeof credentials;
		t.equal(active.map(c => c.provider).sort(), ["anthropic", "google-ai-ultra"]);
		t.equal(active.find(c => c.provider === "google-ai-ultra")?.credential, local);
	}),
];
