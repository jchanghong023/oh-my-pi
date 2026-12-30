import * as nodePath from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import {
	fence,
	headless,
	jsonl,
	loopbackFallback,
	modelArgs,
	reply,
	service,
	settings,
	stream,
	toolCall,
} from "./fixtures";

const codeModel = "deepseek-v4.1-flash-1017";
const ascendKey = "fixture-ascend-api-key";
const employee = "00999999";

async function openLogin(t: Context, env: Record<string, string>, provider: string, prompt: string) {
	const ui = await terminal(t, [...modelArgs, "--model", "other/fixture-default"], { env, cols: 140, rows: 38 });
	await ui.wait("fixture-default");
	await ui.type(`/login ${provider}`);
	await ui.keys("enter");
	await ui.wait(prompt);
	return ui;
}

export default [
	test("在原始流窗口查看 CodeAgent 的思考与回复", async (t: Context) => {
		const prompt = "Explain the difference between merge and rebase.";
		const server = service(t, wire => {
			if (wire.path === "/codeagent/v1/models") return Response.json({ data: [{ id: codeModel }] });
			if (wire.path !== "/codeagent/v1/chat/completions") return new Response(null, { status: 404 });
			const userTurn = (wire.body.messages as Record<string, unknown>[]).some(
				m => m.role === "user" && JSON.stringify(m.content).includes(prompt),
			);
			if (!userTurn) return reply(wire, "Fixture auxiliary response.");
			return stream(wire.body.model, [
				{ reasoning_content: "Comparing branch histories" },
				{ content: "Merge preserves branch history." },
			]);
		});
		const env = await fence(t, server.origin, { "http://10.242.201.214:8317": "/codeagent" });
		const imported = await t.cli(["auth", "import", "-"], {
			env,
			stdin: JSON.stringify({
				version: 1,
				credentials: [{ provider: "codeagent", credential: { type: "api_key", key: employee } }],
			}),
		});
		t.check(imported.code === 0, "隔离 Profile 已导入测试工号", imported);
		await settings(t, { display: { toolActivity: "detailed" } });
		const ui = await terminal(t, [...modelArgs, "--model", `codeagent/${codeModel}`, "--thinking", "high"], {
			env,
			cols: 140,
			rows: 38,
		});
		await ui.wait(/V4\.1 Flash 1017/i, 8000);
		await ui.type(prompt);
		await ui.keys("enter");
		await ui.wait("Merge preserves branch history.", 8000);
		await ui.type("/debug raw-sse");
		await ui.keys("enter");
		await ui.wait(/events\s+[1-9]\d*\b/i);
		await ui.wait("Merge preserves branch history.", 5_000);
		await ui.keys("pageup");
		await ui.wait("Comparing branch histories", 5_000);
	}),
	test(
		"CodeAgent 登录后重启对话，查看用量与请求转储",
		async (t: Context) => {
			const server = service(t, request => {
				if (request.path === "/codeagent/v1/models") {
					return Response.json({
						data: [{ id: "fixture-new-codeagent", context_length: 1024, reasoning: false }],
					});
				}
				if (request.path !== "/codeagent/v1/chat/completions") return new Response(null, { status: 404 });
				return stream(
					request.body.model,
					[{ reasoning_content: "fixture internal progress" }, { content: "CodeAgent fixture reply" }],
					"stop",
					{
						prompt_tokens: 20,
						completion_tokens: 10,
						total_tokens: 30,
						completion_tokens_details: { reasoning_tokens: 3 },
					},
				);
			});
			const registryAttempts = nodePath.join(t.dir, "registry-attempts.txt");
			const env = await fence(
				t,
				server.origin,
				{ "http://10.242.201.214:8317": "/codeagent" },
				{ registryAttempts },
			);
			await loopbackFallback(t, `${server.origin}/startup/v1`);
			await settings(t, { retry: { enabled: false } });
			t.step("粘贴工号登录，重启后调用");
			const ui = await openLogin(t, env, "codeagent", "请输入工号");
			await ui.paste(employee);
			await ui.keys("enter");
			await ui.wait(/Successfully logged in to CodeAgent/);
			await ui.close();
			t.equal(
				server.requests.filter(r => r.path.startsWith("/codeagent/")),
				[],
			);
			t.step("从共享中心同步新型号，重启后使用缓存的型号对话");
			const refresh = await t.cli(["models", "refresh", "codeagent", "--json", "--no-extensions"], { env });
			t.check(refresh.code === 0, "成功刷新 CodeAgent 目录", refresh);
			t.equal(
				server.requests.filter(r => r.path.startsWith("/codeagent/")).map(r => [r.method, r.path, r.auth]),
				[["GET", "/codeagent/v1/models", `Bearer ${employee}`]],
			);
			const ok = await t.cli(
				[
					...modelArgs,
					"--model",
					"codeagent/fixture-new-codeagent",
					"--thinking",
					"off",
					"--mode",
					"json",
					"Explain how git status works.",
				],
				{
					env: { ...env, PI_REQ_DEBUG: "1" },
				},
			);
			t.check(ok.code === 0 && ok.stdout.includes("CodeAgent fixture reply"), "在成功登录后完成 CodeAgent 对话", ok);
			const messages = jsonl(ok.stdout)
				.filter(frame => frame.type === "message_end")
				.map(frame => frame.message) as Record<string, unknown>[];
			const assistant = messages.find(m => m.role === "assistant");
			const usage = assistant?.usage as Record<string, unknown> | undefined;
			t.equal(usage?.output, 10);
			t.equal(usage?.totalTokens, 30);
			t.equal(usage?.reasoningTokens, 3);
			const submitted = server.requests.filter(r => r.path.startsWith("/codeagent/") && r.method === "POST");
			t.equal(
				submitted.map(r => r.body.model),
				["fixture-new-codeagent"],
			);
			t.equal(
				submitted.map(r => [
					r.method,
					r.path,
					r.auth,
					r.headers.get("x-auth-token"),
					r.body.tool_stream,
					r.body.thinking,
					r.body.max_tokens,
				]),
				[
					[
						"POST",
						"/codeagent/v1/chat/completions",
						`Bearer ${employee}`,
						null,
						undefined,
						{ type: "disabled" },
						49152,
					],
				],
			);
			const requestDump = await Bun.file(nodePath.join(t.cwd, "rr-session-1.json")).text();
			const responseDump = await Bun.file(nodePath.join(t.cwd, "rr-session-1.res.log")).text();
			t.check(
				requestDump.includes("/v1/chat/completions") && !requestDump.includes(`Bearer ${employee}`),
				"请求转储记录路径但不泄漏凭据",
				requestDump,
			);
			t.check(
				responseDump.includes("HTTP 200") &&
					responseDump.includes("fixture internal progress") &&
					responseDump.includes("CodeAgent fixture reply"),
				"响应转储包含原始思考和正文事件",
				responseDump,
			);
			const listing = await t.cli(["models", "ls", "codeagent", "--json", "--no-extensions"], { env });
			const catalog = jsonl(listing.stdout).find(row => Array.isArray(row.models))?.models as
				| Record<string, unknown>[]
				| undefined;
			t.check(listing.code === 0, "重启后读取 CodeAgent 目录", listing);
			t.equal(
				catalog?.filter(row => row.provider === "codeagent").map(row => [row.id, row.contextWindow, row.maxTokens]),
				[["fixture-new-codeagent", 409600, 49152]],
			);
			t.check(!(await Bun.file(registryAttempts).exists()), "使用工号登录和对话无需读取注册表", registryAttempts);
		},
		{ timeoutMs: 75_000 },
	),

	test(
		"Ascend 只读取登录密钥，重启发现动态型号、调用对话并退出",
		async (t: Context) => {
			let roster = ["qwen4-35b-a3b", "fixture-non-qwen"];
			let exerciseTool = false;
			const server = service(t, request => {
				if (request.path === "/ascend/v1/models") return Response.json({ data: roster.map(id => ({ id })) });
				if (request.path === "/ascend/v1/chat/completions") {
					const messages = request.body.messages as Record<string, unknown>[];
					if (exerciseTool && !messages.some(message => message.role === "tool")) {
						return toolCall(
							request,
							"read",
							{ path: "ascend-sample.txt" },
							"Fixture Ascend thinking before read.",
						);
					}
					return reply(request, "Ascend fixture reply");
				}
				return new Response(null, { status: 404 });
			});
			const env = {
				...(await fence(t, server.origin, { "https://models.ascend.huawei.com": "/ascend" })),
				ASCEND_API_KEY: "fixture-forbidden-environment-key",
			};
			await loopbackFallback(t, `${server.origin}/startup/v1`);
			await settings(t, { modelRoles: { default: "other/fixture-default" }, retry: { enabled: false } });
			const requests = () => server.requests.filter(r => r.path.startsWith("/ascend/"));

			t.step("真实终端登录后使用测试密钥获取账户目录");
			const ui = await openLogin(t, env, "ascend", "请输入 Ascend API Key");
			await ui.paste(ascendKey);
			await ui.keys("enter");
			await ui.wait(/Successfully logged in to Ascend/);
			await ui.close();
			t.check(
				requests().some(
					r => r.method === "GET" && r.path === "/ascend/v1/models" && r.auth === `Bearer ${ascendKey}`,
				),
				"登录触发基于保存密钥的模型发现",
				requests(),
			);

			t.step("重启复用登录，刷新目录替换下架型号");
			roster = ["qwen4-35b-a3b", "fixture-new-ascend"];
			const refreshed = await t.cli(["models", "refresh", "ascend", "--json", "--no-extensions"], { env });
			t.check(refreshed.code === 0, "重启后成功刷新目录", refreshed);
			const models = (jsonl(refreshed.stdout).find(line => Array.isArray(line.models))?.models ?? []) as Record<
				string,
				unknown
			>[];
			t.equal(
				models.filter(m => m.provider === "ascend").map(m => [m.id, m.contextWindow, m.maxTokens, m.input]),
				[
					["fixture-new-ascend", 200000, 32768, ["text"]],
					["qwen4-35b-a3b", 200000, 32768, ["text", "image"]],
				],
			);
			await Bun.write(
				nodePath.join(t.cwd, "pixel.png"),
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+evZkAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const result = await t.cli(
				[...modelArgs, "--model", "ascend/qwen4-35b-a3b", "-p", "@pixel.png", "Describe this image."],
				{ env },
			);
			t.check(
				result.code === 0 && result.stdout.includes("Ascend fixture reply"),
				"重启后的对话使用已保存 Ascend 登录",
				result,
			);
			t.equal(
				requests()
					.filter(r => r.method === "POST")
					.map(r => [r.path, r.auth, r.body.model]),
				[["/ascend/v1/chat/completions", `Bearer ${ascendKey}`, "qwen4-35b-a3b"]],
			);
			t.check(
				requests().every(r => r.auth === `Bearer ${ascendKey}`),
				"发现和对话只发送保存的密钥",
				requests(),
			);
			const multimodal = (
				requests().find(r => r.method === "POST")?.body.messages as Record<string, unknown>[] | undefined
			)?.filter(m => m.role === "user");
			t.check(
				/data:image\/[^;]+;base64,/.test(JSON.stringify(multimodal)),
				"内置 Qwen 请求同时携带公开入口附加的真实图片",
				multimodal,
			);

			t.step("验证 Ascend 原生模型接收工具并回读真实文件，保留流式思考");
			exerciseTool = true;
			await Bun.write(nodePath.join(t.cwd, "ascend-sample.txt"), "fixture-ascend-read-content");
			const startTool = requests().length;
			const toolTurn = await t.cli(
				[
					...headless,
					"--no-session",
					"--tools",
					"read",
					"--model",
					"ascend/qwen4-35b-a3b",
					"--mode",
					"json",
					"Read ascend-sample.txt.",
				],
				{ env },
			);
			t.check(
				toolTurn.code === 0 &&
					toolTurn.stdout.includes("Fixture Ascend thinking before read.") &&
					toolTurn.stdout.includes("Ascend fixture reply"),
				"公开事件包含思考及工具执行后的回复",
				toolTurn,
			);
			const toolPosts = requests()
				.slice(startTool)
				.filter(r => r.method === "POST");
			t.equal(toolPosts.length, 2);
			const toolMessages = toolPosts[1].body.messages as Record<string, unknown>[];
			t.check(
				toolMessages.some(
					m =>
						m.role === "tool" &&
						m.tool_call_id === "fixture-call" &&
						String(m.content).includes("fixture-ascend-read-content"),
				),
				"Ascend 后续请求包含真实文件读取结果",
				toolMessages,
			);
			exerciseTool = false;

			t.step("在同一临时 Profile 退出 Ascend");
			const logout = await terminal(t, [...headless, "--no-session", "--model", "other/fixture-default"], {
				env,
				cols: 140,
				rows: 38,
			});
			await logout.wait("fixture-default");
			await logout.type("/logout ascend");
			await logout.keys("enter");
			await logout.wait("Select Ascend account to log out", 8000);
			await logout.keys("enter");
			await logout.wait(/Successfully logged out.*Ascend/);
			await logout.close();
		},
		{ timeoutMs: 75_000 },
	),
];
