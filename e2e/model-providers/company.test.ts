import * as nodePath from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	companySettings,
	fence,
	headless,
	jsonl,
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

	test("认证网关 stdio 使用 Claude 凭据并返回公司的回复", async (t: Context) => {
		const server = service(t, request => reply(request, "company stdio fixture reply"));
		const env = await companySettings(t, server.origin);
		t.step("向公开 stdio 网关提交显式 company 模型请求");
		const run = await t.cli(["auth-gateway", "stdio"], {
			env,
			stdin: `${JSON.stringify({
				id: 1,
				path: "/v1/chat/completions",
				body: { model: `company/${deepseek}`, messages: [{ role: "user", content: "Hello" }] },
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
				const run = await t.cli(
					[...modelArgs, "--model", selector, "-p", "Explain how to review a pull request."],
					{ env },
				);
				t.check(run.code === 0 && run.stdout.includes("company role fixture"), `使用 ${selector} 对话成功`, run);
			};
			t.step("先使用默认轻量角色，再覆盖角色");
			await chat("@smol");
			await settings(t, { modelRoles: { smol: `company/${deepseek}` } });
			const config = Bun.file(nodePath.join(t.cwd, ".omp", "config.yml"));
			const original = await config.text();
			await chat("@smol");
			t.equal(
				server.requests.map(r => r.body.model),
				[qwen, deepseek],
			);
			t.equal(await config.text(), original);
		},
		{ timeoutMs: 50_000 },
	),
];
