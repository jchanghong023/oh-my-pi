import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { fence, jsonl, modelArgs, reply, service, settings } from "./fixtures";
import { connectProxy, fixtureTls } from "./tls-proxy";

const officialHost = "models.ascend.huawei.com";
const redirectedHost = "redirect.ascend.fixture.invalid";
const model = "qwen4-35b-a3b";
const key = "ASCEND_API_KEY";

export default [
	test(
		"Ascend 发现及图文请求遵循通用代理、证书验证和跨源重定向规则",
		async (t: Context) => {
			const tls = service(
				t,
				wire => {
					if (wire.path === "/v1/models") return Response.json({ data: [{ id: model }] });
					if (wire.path === "/v1/chat/completions") {
						return new Response(null, {
							status: 307,
							headers: { location: `https://${redirectedHost}/redirected` },
						});
					}
					if (wire.path === "/redirected") return reply(wire, "Fixture Ascend TLS reply.");
					return new Response(null, { status: 404 });
				},
				fixtureTls,
			);
			const proxy = await connectProxy(t, tls.origin, [officialHost, redirectedHost]);
			const env = {
				...(await fence(
					t,
					proxy.origin,
					{},
					{ tunnelOrigins: [`https://${officialHost}`, `https://${redirectedHost}`] },
				)),
				NODE_TLS_REJECT_UNAUTHORIZED: "1",
				ASCEND_API_KEY: "fixture-config-key",
			};
			const imported = await t.cli(["auth", "import", "-"], {
				env,
				stdin: JSON.stringify({
					version: 1,
					credentials: [{ provider: "ascend", credential: { type: "api_key", key, source: "login" } }],
				}),
			});
			t.check(imported.code === 0, "仅保存隔离的 Ascend 测试账号", imported);
			const refresh = (env: Record<string, string>) =>
				t.cli(["models", "refresh", "ascend", "--json", "--no-extensions"], { env });
			t.step("使用测试代理但未指定测试 CA 时验证握手失败");
			const untrusted = await refresh(env);
			t.check(
				proxy.requested.includes(`${officialHost}:443`) &&
					tls.requests.length === 0 &&
					/ascend model discovery failed/i.test(untrusted.stderr),
				"请求抵达回环代理，但无信任证书时无法发送 HTTP 请求",
				{ untrusted, tunnels: proxy.requested, requests: tls.requests },
			);
			const ca = path.join(t.dir, "ascend-test-ca.pem");
			await Bun.write(ca, fixtureTls.cert);
			const trusted = { ...env, NODE_EXTRA_CA_CERTS: ca };
			const beforeBypass = proxy.requested.length;
			const bypass = await refresh({ ...trusted, NO_PROXY: officialHost });
			t.check(
				proxy.requested.length === beforeBypass &&
					tls.requests.length === 0 &&
					/ascend model discovery failed/i.test(bypass.stderr),
				"Ascend 尊重用户 NO_PROXY；测试防火墙拒绝未代理的正式主机",
				{ bypass, tunnels: proxy.requested },
			);
			t.step("显式信任测试 CA 后发现模型，并通过相同代理调用对话");
			const catalog = await refresh(trusted);
			const models = jsonl(catalog.stdout).find(row => Array.isArray(row.models))?.models as
				| Record<string, unknown>[]
				| undefined;
			t.check(
				catalog.code === 0 && models?.some(row => row.selector === `ascend/${model}`),
				"信任测试证书后可发现账户型号",
				catalog,
			);
			await settings(t, { retry: { enabled: false } });
			await Bun.write(
				path.join(t.cwd, "pixel.png"),
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+evZkAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const chat = (selector: string) =>
				t.cli([...modelArgs, "--model", selector, "-p", "@pixel.png", "Fixture Ascend multimodal."], {
					env: { ...trusted, PI_PROXY_ASCEND: ' "" ' },
				});
			t.step("供应商代理为空引号时，图文请求仍使用全局代理");
			const builtIn = await chat(`ascend/${model}`);
			t.check(
				builtIn.code === 0 && builtIn.stdout.includes("Fixture Ascend TLS reply."),
				"通过代理和受信证书完成原生 Ascend 图文请求",
				builtIn,
			);
			t.equal(
				tls.requests.map(r => [r.method, r.path, r.auth]),
				[
					["GET", "/v1/models", `Bearer ${key}`],
					["POST", "/v1/chat/completions", `Bearer ${key}`],
					["POST", "/redirected", null],
				],
			);
			t.step("对照手动配置的同一 Ascend OpenAI 端点及图文请求");
			await Bun.write(
				path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
				JSON.stringify({
					providers: {
						"manual-ascend": {
							baseUrl: `https://${officialHost}/v1`,
							api: "openai-completions",
							apiKey: key,
							authHeader: true,
							models: [
								{
									id: model,
									input: ["text", "image"],
									contextWindow: 200000,
									maxTokens: 32768,
									reasoning: true,
								},
							],
						},
					},
				}),
			);
			const manual = await chat(`manual-ascend/${model}`);
			t.check(
				manual.code === 0 && manual.stdout.includes("Fixture Ascend TLS reply."),
				"手动配置访问同一端点并收到相同结果",
				manual,
			);
			const turns = tls.requests.filter(
				r => r.method === "POST" && JSON.stringify(r.body.messages).includes("Fixture Ascend multimodal."),
			);
			t.equal(
				turns.map(r => [r.path, r.auth]),
				[
					["/v1/chat/completions", `Bearer ${key}`],
					["/redirected", null],
					["/v1/chat/completions", `Bearer ${env.ASCEND_API_KEY}`],
					["/redirected", null],
				],
			);
			t.check(proxy.requested.includes(`${redirectedHost}:443`), "受控重定向也使用同一代理", proxy.requested);
			const content = turns.map(
				w => (w.body.messages as Record<string, unknown>[]).find(m => m.role === "user")?.content,
			);
			t.check(/data:image\/[^;]+;base64,/.test(JSON.stringify(content[0])), "内置调用实际携带图片", content[0]);
			t.equal(
				content,
				Array.from({ length: 4 }, () => content[0]),
			);
		},
		{ timeoutMs: 40_000 },
	),
];
