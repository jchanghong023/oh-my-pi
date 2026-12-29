import * as nodePath from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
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
	test("CodeAgent 同网关其他型号可复用工号，改址后仅使用显式密钥", async (t: Context) => {
		const server = service(t, wire => {
			if (wire.path.endsWith("/models")) return Response.json({ data: [{ id: "fixture-extra" }] });
			return reply(wire, "Gateway fixture reply");
		});
		const env = await fence(t, server.origin, { "http://10.242.201.214:8317": "/company" });
		t.secret(employee);
		const imported = await t.cli(["auth", "import", "-"], {
			env,
			stdin: JSON.stringify({
				version: 1,
				credentials: [{ provider: "codeagent", credential: { type: "api_key", key: employee, source: "login" } }],
			}),
		});
		t.equal(imported.code, 0);
		const file = nodePath.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml");
		const call = async (baseUrl: string, apiKey?: string) => {
			const codeagent = {
				baseUrl,
				api: "openai-completions",
				apiKey,
				auth: "oauth",
				authHeader: true,
				models: [{ id: "fixture-extra", contextWindow: 131072, maxTokens: 1024 }],
				discovery: { type: "openai-models-list" },
			};
			await Bun.write(file, JSON.stringify({ providers: { codeagent } }));
			return t.cli([...modelArgs, "--model", "codeagent/fixture-extra", "-p", "Fixture gateway prompt."], { env });
		};
		const official = await call("http://10.242.201.214:8317/v1/");
		t.check(official.code === 0 && official.stdout.includes("Gateway fixture reply"), "同网关对话成功", official);
		const chat = server.requests.find(r => r.path === "/company/v1/chat/completions");
		t.equal(chat?.auth, `Bearer ${employee}`);
		t.equal(chat?.body.model, "fixture-extra");
		const custom = `${server.origin}/custom/v1`;
		const denied = await call(custom);
		t.check(denied.code !== 0, "未给新地址配置密钥时不可用", denied);
		const leaks = server.requests.filter(r => r.path.startsWith("/custom/") && r.auth);
		t.equal(leaks, []);
		const key = crypto.randomUUID();
		t.secret(key);
		const separate = await call(custom, key);
		t.check(separate.code === 0 && separate.stdout.includes("Gateway fixture reply"), "自定义密钥可用", separate);
		const requests = server.requests.filter(r => r.path.startsWith("/custom/") && r.auth);
		t.check(
			requests.some(r => r.path.endsWith("/chat/completions")),
			"自定义地址收到对话请求",
			requests,
		);
		t.check(
			requests.every(r => r.auth === `Bearer ${key}`),
			"自定义地址仅收到指定的密钥",
			requests,
		);
	}),
	test("CodeAgent 首个原始流事件推进终端诊断，并可在原始流窗口查看", async (t: Context) => {
		const prompt = "Fixture inspect held CodeAgent stream.";
		const encoder = new TextEncoder();
		const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
		const server = service(t, wire => {
			if (wire.path !== "/codeagent/v1/chat/completions") return new Response(null, { status: 404 });
			const userTurn = (wire.body.messages as Record<string, unknown>[]).some(
				m => m.role === "user" && JSON.stringify(m.content).includes(prompt),
			);
			if (!userTurn) return reply(wire, "Fixture auxiliary response.");
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						started.resolve(controller);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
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
		t.step("收到对话请求，但受控服务尚未发送任何流事件");
		await t.wait(
			() => server.requests.some(w => w.path === "/codeagent/v1/chat/completions"),
			"测试服务收到对话请求",
			6000,
		);
		const controller = await started.promise;
		await ui.type("/debug raw-sse");
		await ui.keys("enter");
		await ui.wait(/events\s+0\b/i, 6000);
		t.step("放行首个思考数据事件，再完成模型回复");
		controller.enqueue(
			encoder.encode(
				`data: ${JSON.stringify({
					model: codeModel,
					choices: [
						{ index: 0, delta: { reasoning_content: "fixture-first-wire-reasoning" }, finish_reason: null },
					],
				})}\n\n`,
			),
		);
		const first = await ui.wait("fixture-first-wire-reasoning", 6000);
		t.check(/\bevents\s+1\b/i.test(first), "原始流窗口从零推进到首个数据事件", first);
		controller.enqueue(
			encoder.encode(
				`data: ${JSON.stringify({
					model: codeModel,
					choices: [{ index: 0, delta: { content: "Fixture held stream completed." }, finish_reason: "stop" }],
				})}\n\ndata: [DONE]\n\n`,
			),
		);
		controller.close();
		await ui.wait("Fixture held stream completed.", 8000);
	}),
	test(
		"CodeAgent 拒绝空工号，去空白保存且登录不请求网关；按网关协议调试流响应",
		async (t: Context) => {
			let denied = false;
			let useAlternateUsage = false;
			const server = service(t, request => {
				if (request.path !== "/codeagent/v1/chat/completions") return new Response(null, { status: 404 });
				if (denied) return Response.json({ error: { message: "fixture CodeAgent rejected" } }, { status: 401 });
				return stream(
					request.body.model,
					[{ reasoning_content: "fixture internal progress" }, { content: "CodeAgent fixture reply" }],
					"stop",
					{
						prompt_tokens: 20,
						completion_tokens: 10,
						total_tokens: 30,
						...(useAlternateUsage ? {} : { completion_tokens_details: { reasoning_tokens: 3 } }),
						output_tokens_details: { reasoning_tokens: 7 },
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
			const call = (debug = false) =>
				t.cli(
					[
						...modelArgs,
						"--model",
						`codeagent/${codeModel}`,
						"--thinking",
						"off",
						"--mode",
						"json",
						"Fixture CodeAgent prompt.",
					],
					{
						env: { ...env, ...(debug ? { PI_REQ_DEBUG: "1" } : {}) },
					},
				);
			t.step("首次输入空工号后没有可用 CodeAgent 登录，也没有网关请求");
			const blank = await openLogin(t, env, "codeagent", "请输入工号");
			await blank.keys("enter");
			await blank.wait(/请输入工号|Login failed|empty|required/i);
			await blank.close();
			const missing = await call();
			t.check(missing.code !== 0, "不使用未登录的 CodeAgent", missing);
			t.equal(
				server.requests.filter(r => r.path.startsWith("/codeagent/")),
				[],
			);

			t.step("登录输入带首尾空白的测试工号，重启后调用");
			const ui = await openLogin(t, env, "codeagent", "请输入工号");
			await ui.paste(`  ${employee}  `);
			await ui.keys("enter");
			await ui.wait(/Successfully logged in to CodeAgent/);
			await ui.close();
			t.equal(
				server.requests.filter(r => r.path.startsWith("/codeagent/")),
				[],
			);
			const ok = await call(true);
			t.check(ok.code === 0 && ok.stdout.includes("CodeAgent fixture reply"), "在成功登录后完成 CodeAgent 对话", ok);
			const messages = jsonl(ok.stdout)
				.filter(frame => frame.type === "message_end")
				.map(frame => frame.message) as Record<string, unknown>[];
			const assistant = messages.find(m => m.role === "assistant");
			const usage = assistant?.usage as Record<string, unknown> | undefined;
			t.equal(usage?.output, 10);
			t.equal(usage?.totalTokens, 30);
			t.equal(usage?.reasoningTokens, 3);
			const submitted = server.requests.filter(r => r.path.startsWith("/codeagent/"));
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
			const model = catalog?.find(row => row.id === codeModel);
			t.check(
				listing.code === 0 && model?.contextWindow === 409600 && model.maxTokens === 49152,
				"内置模型目录公开实际上下文和输出上限",
				{ listing, model },
			);
			useAlternateUsage = true;
			const alternate = await call();
			const alternateEnd = jsonl(alternate.stdout).find(
				frame =>
					frame.type === "message_end" &&
					(frame.message as Record<string, unknown> | undefined)?.role === "assistant",
			);
			const alternateUsage = (alternateEnd?.message as Record<string, unknown> | undefined)?.usage as
				| Record<string, unknown>
				| undefined;
			t.check(alternate.code === 0, "网关可只返回备用思考用量字段", alternate);
			t.equal([alternateUsage?.reasoningTokens, alternateUsage?.output, alternateUsage?.totalTokens], [7, 10, 30]);
			t.step("借助公开认证网关指定低于默认值的输出上限");
			const capped = await t.cli(["auth-gateway", "stdio"], {
				env,
				stdin: `${JSON.stringify({
					id: 10,
					path: "/v1/chat/completions",
					body: {
						model: `codeagent/${codeModel}`,
						messages: [{ role: "user", content: "Fixture custom output cap." }],
						max_tokens: 384,
					},
				})}\n`,
			});
			t.check(
				capped.code === 0 && jsonl(capped.stdout).some(row => row.id === 10 && row.status === 200),
				"认证网关成功完成显式限制的请求",
				capped,
			);
			const cappedRequest = server.requests.filter(r => r.path.startsWith("/codeagent/")).at(-1);
			t.equal(cappedRequest?.body.max_tokens, 384);

			t.step("网关拒绝工号时保留失败及错误响应转储");
			denied = true;
			const failed = await call(true);
			t.check(
				failed.code !== 0 && /fixture CodeAgent rejected|401/i.test(`${failed.stdout}\n${failed.stderr}`),
				"将 CodeAgent 拒绝反馈给用户",
				failed,
			);
			const errorDump = await Bun.file(nodePath.join(t.cwd, "rr-session-2.res.log")).text();
			t.check(
				errorDump.includes("HTTP 401") && errorDump.includes("fixture CodeAgent rejected"),
				"错误响应也被转储",
				errorDump,
			);
			t.check(
				!(await Bun.file(registryAttempts).exists()),
				"未登录及鉴权失败时均未启动读取注册表的命令",
				registryAttempts,
			);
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
			const chat = (files: string[] = []) =>
				t.cli([...modelArgs, "--model", "ascend/qwen4-35b-a3b", "-p", ...files, "Fixture Ascend prompt."], { env });
			t.step("未登录时，即使配置 ASCEND_API_KEY 也不向 Ascend 请求");
			const unsigned = await chat();
			t.check(unsigned.code !== 0, "环境变量不提供 Ascend 登录", unsigned);
			t.equal(requests(), []);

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
			const result = await chat(["@pixel.png"]);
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

			t.step("同一已登录 Profile 切到内网不会暴露 Ascend 型号");
			const beforeOffline = requests().length;
			const offline = await t.cli(["models", "ls", "ascend", "--json", "--no-extensions"], {
				env: { ...env, ...(await companySettings(t, `${server.origin}/company`)) },
			});
			const offlineCatalog = jsonl(offline.stdout).find(line => Array.isArray(line.models))?.models as
				| Record<string, unknown>[]
				| undefined;
			t.check(
				offline.code === 0 &&
					offlineCatalog !== undefined &&
					!offlineCatalog.some(row => row.provider === "ascend"),
				"内网目录不包含 Ascend，独立于保存的凭据",
				offline,
			);
			t.equal(requests().length, beforeOffline);

			t.step("在同一临时 Profile 退出后不再使用原密钥");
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
			const before = requests().length;
			const signedOut = await chat();
			t.check(signedOut.code !== 0, "退出后该 Ascend 型号不能再调用", signedOut);
			t.equal(requests().length, before);
		},
		{ timeoutMs: 75_000 },
	),
];
