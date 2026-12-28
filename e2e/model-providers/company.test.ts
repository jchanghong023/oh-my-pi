import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import {
	companySettings,
	fence,
	headless,
	jsonl,
	loopbackFallback,
	modelArgs,
	reply,
	service,
	settings,
	testToken,
	toolCall,
} from "./fixtures";

const deepseek = "Deepseek-v4.1-Flash";
const qwen = "Qwen3.8-27B";

export default [
	test("内网复用 Claude 登录，读取文件后续传思考和工具结果", async (t: Context) => {
		const server = service(t, request => {
			if (request.path !== "/company/v1/chat/completions") return new Response(null, { status: 404 });
			return server.requests.length === 1
				? toolCall(request, "read", { path: "sample.txt" }, "Inspect local fixture.")
				: reply(request, "Fixture read complete.");
		});
		const env = {
			...(await fence(t, server.origin)),
			...(await companySettings(t, `${server.origin}/company/v1/`)),
		};
		await Bun.write(nodePath.join(t.cwd, "sample.txt"), "e2e-fixture-829");
		t.step("直接启动内网对话，不执行额外登录");
		const run = await t.cli([...headless, "--no-session", "--tools", "read", "-p", "Read sample.txt."], { env });
		t.check(run.code === 0 && run.stdout.includes("Fixture read complete."), "本地读取后收到公司模型回复", run);
		t.equal(
			server.requests.map(r => [
				r.path,
				r.auth,
				r.body.model,
				r.body.reasoning_effort,
				r.body.stream,
				r.body.thinking,
			]),
			[
				["/company/v1/chat/completions", `Bearer ${testToken}`, deepseek, "high", true, undefined],
				["/company/v1/chat/completions", `Bearer ${testToken}`, deepseek, "high", true, undefined],
			],
		);
		const messages = server.requests[1].body.messages as Record<string, unknown>[];
		t.check(
			messages.some(m => m.role === "assistant" && m.reasoning === "Inspect local fixture.") &&
				messages.some(
					m =>
						m.role === "tool" &&
						m.tool_call_id === "fixture-call" &&
						String(m.content).includes("e2e-fixture-829"),
				),
			"第二次请求包含上一轮思考和真实文件内容",
			messages,
		);
	}),

	test(
		"内网认证被拒及恢复会话均保留原模型，不向备用泄漏会话",
		async (t: Context) => {
			let rejected = false;
			const server = service(t, request => {
				if (!request.path.startsWith("/company/")) return reply(request, "Unexpected fallback disclosure.");
				return rejected
					? Response.json(
							{ type: "error", error: { type: "authentication_error", message: "Invalid company token" } },
							{ status: 401 },
						)
					: reply(request, "Company fixture persisted.");
			});
			const proxy = await fence(t, server.origin);
			const env = { ...proxy, ...(await companySettings(t, `${server.origin}/company`)) };
			await loopbackFallback(t, `${server.origin}/fallback/v1`);
			await settings(t, {
				retry: { enabled: true, modelFallback: true, fallbackChains: { default: ["other/fixture-default"] } },
			});
			const args = [...headless, "--no-tools"];
			t.step("先验证普通模式确实可调用已配置的备用模型");
			const standby = await t.cli(
				[...modelArgs, "--model", "other/fixture-default", "-p", "Probe fixture availability."],
				{ env: proxy },
			);
			t.check(
				standby.code === 0 && standby.stdout.includes("Unexpected fallback disclosure."),
				"本地模拟备用正常可用",
				standby,
			);
			const observed = server.requests.length;
			t.step("用可用凭据创建真实可恢复内网会话");
			const seed = await t.cli([...args, "-p", "Remember PRIVATE-FIXTURE-829."], { env });
			t.check(seed.code === 0 && seed.stdout.includes("Company fixture persisted."), "公司会话建立成功", seed);
			rejected = true;
			t.step("凭据被服务拒绝，直接请求和恢复后请求均失败");
			for (const selection of [["--no-session"], ["--continue"]]) {
				const run = await t.cli([...args, ...selection, "-p", "Continue the task."], { env });
				t.check(
					run.code === 1 && /401|authentication|Invalid company token/i.test(run.stderr),
					"认证错误且非零退出",
					run,
				);
			}
			const calls = server.requests.slice(observed).filter(r => r.path.endsWith("/chat/completions"));
			t.equal(
				calls.map(r => [r.path, r.body.model]),
				Array.from({ length: 3 }, () => ["/company/v1/chat/completions", deepseek]),
			);
			t.check(
				JSON.stringify(calls[2].body.messages).includes("PRIVATE-FIXTURE-829"),
				"恢复请求确实包含原公司会话内容",
				calls[2].body.messages,
			);
		},
		{ timeoutMs: 45_000 },
	),

	test("内网进程只在重启后读取更新的 Claude 凭据", async (t: Context) => {
		const rotated = "fixture-rotated-company-token";
		const server = service(t, request => {
			return request.path === "/v1/chat/completions"
				? reply(request, "Company fixture snapshot reply.")
				: new Response(null, { status: 404 });
		});
		const env = await companySettings(t, server.origin);
		const client = await rpc(t, modelArgs, { env });
		const send = async (message: string, endCount: number) => {
			const response = await client.send({ type: "prompt", message });
			t.equal(response.success, true);
			await t.wait(
				() => client.events.filter(frame => frame.type === "agent_end").length >= endCount,
				"原进程完成模型调用",
				8000,
			);
		};
		t.step("首次对话后更新隔离的 Claude 设置");
		await send("Fixture before credential rotation.", 1);
		await companySettings(t, server.origin, undefined, rotated);
		await send("Fixture while process is still running.", 2);
		await client.close();
		t.step("重启后验证旧新凭据分别被对应进程发送");
		const restarted = await t.cli([...modelArgs, "-p", "Fixture after credential rotation."], { env });
		t.check(
			restarted.code === 0 && restarted.stdout.includes("Company fixture snapshot reply."),
			"更新凭据后重启仍可用",
			restarted,
		);
		t.equal(
			server.requests.filter(r => r.path === "/v1/chat/completions").map(r => r.auth),
			[`Bearer ${testToken}`, `Bearer ${testToken}`, `Bearer ${rotated}`],
		);
	}),

	test("认证网关 stdio 使用 Claude 凭据并返回公司的回复", async (t: Context) => {
		const server = service(t, request => reply(request, "company stdio fixture reply"));
		const env = await companySettings(t, server.origin);
		t.step("向公开 stdio 网关提交显式 company 模型请求");
		const run = await t.cli(["auth-gateway", "stdio"], {
			env,
			stdin: `${JSON.stringify({
				id: 1,
				path: "/v1/chat/completions",
				body: { model: `company/${deepseek}`, messages: [{ role: "user", content: "Fixture hello" }] },
			})}\n`,
		});
		t.check(run.code === 0, "网关以零退出", run);
		const responses = jsonl(run.stdout).filter(event => event.id === 1);
		t.equal(
			responses.map(event => event.status),
			[200],
		);
		const body = responses[0].body as { choices: { message: { content: string } }[] };
		t.equal(body.choices[0].message.content, "company stdio fixture reply");
		t.equal(
			server.requests.map(r => [r.method, r.path, r.auth, r.body.model]),
			[["POST", "/v1/chat/completions", `Bearer ${testToken}`, deepseek]],
		);
	}),

	test(
		"公司模型目录按型号显示上下文，轻量角色支持显式覆盖",
		async (t: Context) => {
			const server = service(t, request => reply(request, "company role fixture"));
			const env = await companySettings(t, server.origin);
			t.step("查询用户可见公司模型目录");
			const listing = await t.cli(["models", "ls", "company", "--json", "--no-extensions"], { env });
			t.check(listing.code === 0, "可列出公司模型", listing);
			const models = (jsonl(listing.stdout).find(row => Array.isArray(row.models))?.models ?? []) as Record<
				string,
				unknown
			>[];
			t.equal(models.find(m => m.selector === `company/${qwen}`)?.contextWindow, 262144);
			t.equal(models.find(m => m.selector === "company/GLM-5.3-public")?.contextWindow, 204800);
			const chat = async (selector: string) => {
				const run = await t.cli([...modelArgs, "--model", selector, "-p", "Answer fixture."], { env });
				t.check(run.code === 0 && run.stdout.includes("company role fixture"), `使用 ${selector} 对话成功`, run);
			};
			t.step("逐个使用公司默认角色，再验证显式角色设置优先");
			const defaults = [
				["@smol", qwen],
				["@slow", "GLM-5.3-public"],
				["@task", deepseek],
				["@plan", deepseek],
				["@tiny", "Qwen3.6-35B-A3B"],
				["@commit", "Qwen3.6-35B-A3B"],
				["@advisor", qwen],
				["@vision", qwen],
			];
			for (const [selector] of defaults) await chat(selector);
			await settings(t, { modelRoles: { smol: `company/${deepseek}` } });
			const config = Bun.file(nodePath.join(t.cwd, ".omp", "config.yml"));
			const original = await config.text();
			await chat("@smol");
			await chat(`company/${qwen}`);
			t.equal(
				server.requests.map(r => r.body.model),
				[...defaults.map(([, id]) => id), deepseek, qwen],
			);
			t.equal(await config.text(), original);
		},
		{ timeoutMs: 50_000 },
	),
];
