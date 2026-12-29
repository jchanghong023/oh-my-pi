import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { type Chat, runtimeProvider, sendPrompt, toolCall } from "./state-provider";

function toolText(chat: Chat, id: string) {
	const content = chat.messages.find(message => message.role === "tool" && message.tool_call_id === id)?.content;
	return typeof content === "string" ? content : (JSON.stringify(content) ?? "");
}

function languages(chat: Chat | undefined): unknown[] {
	const parameters = chat?.tools?.find(tool => tool.function.name === "eval")?.function.parameters;
	if (!parameters || typeof parameters !== "object" || !("properties" in parameters)) return [];
	const { properties } = parameters;
	if (!properties || typeof properties !== "object" || !("language" in properties)) return [];
	const { language } = properties;
	if (!language || typeof language !== "object") return [];
	if ("enum" in language && Array.isArray(language.enum)) return language.enum;
	return "const" in language ? [language.const] : [];
}

export default [
	test("JS Eval 工具参数无法编码时只报本次错误，下一调用仍可读取变量", async (t: Context) => {
		await Bun.write(nodePath.join(t.cwd, "probe.txt"), "e2e-readable\n");
		const fixture = await runtimeProvider(t, chat => {
			if (toolText(chat, "use")) return "Eval sequence finished";
			if (toolText(chat, "bad"))
				return [toolCall("use", "eval", { language: "js", code: "print(e2eRetained + 5)" })];
			if (toolText(chat, "init"))
				return [
					toolCall("bad", "eval", {
						language: "js",
						code: "await tool.read({ path: 'probe.txt', invalid: () => 1 })",
					}),
				];
			return [
				toolCall("init", "eval", {
					language: "js",
					code: "var e2eRetained = 47296; print('retained-initialized')",
				}),
			];
		});
		const client = await rpc(t, [...fixture.args, "--no-session", "--tools", "read,eval"], { env: fixture.env });
		await sendPrompt(t, client, "js-eval", "Run the isolated JavaScript fixture");
		const [first, failure, after] = ["init", "bad", "use"].map(id =>
			fixture.chats.map(chat => toolText(chat, id)).find(Boolean),
		);
		t.check(first?.includes("retained-initialized"), "初次求值确实创建变量", first);
		t.check(
			/clone|serializ|encod/i.test(failure ?? "") && !failure?.includes("e2e-readable"),
			"坏参数触发帧编码错误，未读到文件内容",
			failure,
		);
		t.check(/\b47301\b/.test(after ?? ""), "同一内核使用原值完成下一次求值", after);
		await client.close();
	}),
	test("JS Eval 单帧消费错误不影响后续输出，工作进程退出会通知调用者", async (t: Context) => {
		const fixture = await runtimeProvider(t, chat => {
			if (toolText(chat, "worker-exit")) return "Frame fixture finished";
			if (toolText(chat, "retained")) {
				return [
					toolCall("worker-exit", "eval", {
						language: "js",
						code: "require('node:process').exit(17)",
					}),
				];
			}
			if (toolText(chat, "bad-frame")) {
				return [toolCall("retained", "eval", { language: "js", code: "print(frameRetained + 29)" })];
			}
			return [
				toolCall("bad-frame", "eval", {
					language: "js",
					// The cell's raw stdout can contain non-tool data from a native library.
					// The null JSON frame decodes but throws in the real frame consumer.
					code: `var rawFs = require("node:fs"); var frameRetained = 21792;
rawFs.writeSync(1, "\\n\\x01omp-worker\\x01null\\n");
await tool.write({ path: "frame-payload.txt", content: "0123456789abcdef".repeat(65536) + "END\\n" });
print("AFTER-BAD-FRAME");`,
				}),
			];
		});
		const client = await rpc(t, [...fixture.args, "--no-session", "--tools", "eval,write"], { env: fixture.env });
		await sendPrompt(t, client, "frame-faults", "Run the isolated stdout fault fixture");
		const [after, retained, closed] = ["bad-frame", "retained", "worker-exit"].map(id =>
			fixture.chats.map(chat => toolText(chat, id)).find(Boolean),
		);
		t.check(after?.includes("AFTER-BAD-FRAME"), "读取端处理坏帧后仍交付同一调用的后续输出", after);
		const payload = await Bun.file(nodePath.join(t.cwd, "frame-payload.txt")).text();
		t.check(
			payload === `${"0123456789abcdef".repeat(65536)}END\n`,
			"分块传输的大型工具参数完整写入文件",
			payload.length,
		);
		t.check(/\b21821\b/.test(retained ?? ""), "后续帧完成，内核原有变量仍存在", retained);
		t.check(
			/JS worker crashed.*exited with code 17/is.test(closed ?? ""),
			"不可恢复的工作进程退出报告具体退出码，而不是静默中断",
			closed,
		);
		await client.close();
	}),
	test("启动、新建和恢复会话不探测 Python，首次 Python Eval 才运行版本探测", async (t: Context) => {
		if (process.platform !== "win32") t.block("本例的受控解释器是 Windows 进程");
		const interpreter = nodePath.join(t.dir, "python-probe-fixture.exe");
		const source = nodePath.join(t.dir, "python-probe-fixture.ts");
		const invocations = Bun.file(nodePath.join(t.dir, "python-probe.argv"));
		await Bun.write(
			source,
			`
await Bun.write(${JSON.stringify(invocations.name)}, JSON.stringify(process.argv.slice(2)));
process.exit(231);
`,
		);
		const compiled = await t.run([process.execPath, "build", "--compile", source, "--outfile", interpreter]);
		t.check(
			compiled.code === 0 && (await Bun.file(interpreter).exists()),
			"只在本例临时目录生成解释器探针替身",
			compiled,
		);
		const fixture = await runtimeProvider(
			t,
			chat => {
				if (toolText(chat, "js-after")) return "Python fixture finished";
				if (toolText(chat, "py-first"))
					return [toolCall("js-after", "eval", { language: "js", code: "print(5723 + 712)" })];
				const user = JSON.stringify(chat.messages.filter(message => message.role === "user").at(-1)?.content) ?? "";
				if (user.includes("Request the first Python cell")) {
					return [toolCall("py-first", "eval", { language: "py", code: "print(21135 * 2)" })];
				}
				if (toolText(chat, "js-first")) return "JavaScript-only turn finished";
				return [toolCall("js-first", "eval", { language: "js", code: "print(2105 + 271)" })];
			},
			{ python: { interpreter } },
		);
		const args = [...fixture.args, "--tools", "eval"];
		const client = await rpc(t, args, { env: fixture.env });
		const state = await client.send({ type: "get_state" });
		t.check(
			state.success === true && fixture.chats.length === 0 && !(await invocations.exists()),
			"启动没有运行 Python 探针",
			state,
		);
		await sendPrompt(t, client, "before-python", "Request a JavaScript-only cell");
		const [initial, afterJs] = fixture.chats;
		t.equal(languages(initial).sort(), ["js", "py"]);
		t.equal(languages(afterJs).sort(), ["js", "py"]);
		t.check(
			!!afterJs && /\b2376\b/.test(toolText(afterJs, "js-first")),
			"仅执行 JavaScript 不触发 Python 不可用判定",
			afterJs && toolText(afterJs, "js-first"),
		);
		const saved = await client.send({ type: "get_state" });
		const data = saved.data;
		t.check(
			typeof data === "object" && data !== null && "sessionFile" in data && typeof data.sessionFile === "string",
			"JavaScript 会话已保存",
			saved,
		);
		const fresh = await client.send({ type: "new_session" });
		t.equal(fresh.success, true);
		t.equal(await invocations.exists(), false);
		await client.close();
		const resumed = await rpc(t, [...args, "--resume", data.sessionFile], { env: fixture.env });
		t.equal((await resumed.send({ type: "get_state" })).success, true);
		t.equal(await invocations.exists(), false);
		t.step("首次调用 Python，读取外部进程收到的参数及 OMP 的错误");
		await sendPrompt(t, resumed, "python-probe", "Request the first Python cell");
		const argv: unknown = await invocations.json();
		t.check(
			Array.isArray(argv) && argv[0] === "-c" && typeof argv[1] === "string" && argv[1].includes("sys.version_info"),
			"仅在实际 Eval 请求中启动解释器版本探测",
			argv,
		);
		const failure = fixture.chats.map(chat => toolText(chat, "py-first")).find(Boolean);
		t.check(
			failure?.includes("Python backend is unavailable") &&
				failure.includes("Python 3.1 is too old") &&
				!failure.includes("42270"),
			"Python Eval 返回不可用原因而非冒充执行成功",
			failure,
		);
		t.check(
			fixture.chats.some(chat => /\b6435\b/.test(toolText(chat, "js-after"))),
			"Python 出错后 JavaScript 依然可执行",
			fixture.chats.at(-1)?.messages,
		);
		await resumed.close();
	}),
	test("默认不提供 LSP 和 Eval 提交，显式开启设置后实际生效", async (t: Context) => {
		const fixture = await runtimeProvider(
			t,
			chat =>
				toolText(chat, "commit-check")
					? "Checked commit helper"
					: [
							toolCall("commit-check", "eval", {
								language: "js",
								code: "print('DRAFT=' + typeof globalThis.commit?.draft)",
							}),
						],
			{
				tools: { commands: false },
			},
		);
		for (const enabled of [false, true]) {
			t.step(enabled ? "从新进程观察持久开启的能力" : "不配置能力，走默认启动路径");
			if (enabled) {
				for (const setting of ["lsp.enabled", "commit.enabled"]) {
					const result = await t.cli(["config", "set", setting, "true"], { env: fixture.env });
					t.check(result.code === 0, `持久启用 ${setting}`, result);
				}
			}
			if (!enabled) {
				const denied = await t.cli([...fixture.args, "--mode", "rpc", "--no-session", "--tools", "lsp"], {
					env: fixture.env,
				});
				t.check(
					denied.code !== 0 && denied.stderr.includes("Built-in tool unavailable in this session: lsp"),
					"默认确实禁用语言服务工具",
					denied,
				);
			}
			const client = await rpc(t, [...fixture.args, "--no-session", "--tools", enabled ? "eval,lsp" : "eval"], {
				env: fixture.env,
			});
			if (!enabled) {
				const result = await client.send({ type: "prompt", id: "commit-disabled", message: "/commit" });
				t.check(
					result.success === true && fixture.chats.length === 0,
					"禁用时 /commit 不把用户操作提交到模型",
					result,
				);
				const output = client.events.filter(event => event.type === "command_output");
				t.check(JSON.stringify(output).includes("commit.enabled"), "/commit 解释需开启设置", output);
			}
			const requests = fixture.chats.length;
			await sendPrompt(t, client, `defaults-${enabled}`, "Inspect the commit helper without invoking it");
			const newRequests = fixture.chats.slice(requests);
			t.equal(
				newRequests[0]?.tools?.some(tool => tool.function.name === "lsp"),
				enabled,
			);
			const result = newRequests.map(chat => toolText(chat, "commit-check")).find(Boolean);
			t.check(
				result?.includes(enabled ? "DRAFT=function" : "DRAFT=undefined"),
				"Eval 中提交入口与持久开关一致",
				result,
			);
			await client.close();
		}
	}),
	test("语法缓存落到各配置档的持久根，损坏下载不留下可加载的文件", async (t: Context) => {
		const requests: string[] = [];
		const grammar = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				requests.push(new URL(request.url).pathname);
				return new Response(Bun.zstdCompressSync(new TextEncoder().encode("Invalid Kotlin WASM grammar")));
			},
		});
		t.defer(() => {
			grammar.stop(true);
		});
		const fixture = await runtimeProvider(
			t,
			chat =>
				toolText(chat, "lookup")
					? "Grammar fixture finished"
					: [toolCall("lookup", "ast_grep", { lang: "kotlin", pat: "println($X)", path: "Fixture.kt" })],
			{
				astGrep: { enabled: true },
				tools: { commands: false },
			},
		);
		await Bun.write(nodePath.join(t.cwd, "Fixture.kt"), "fun main() { println(123) }\n");
		const root = t.env.OMP_CONFIG_ROOT;
		const profiles = ["work", "personal"];
		for (const profile of profiles) {
			t.step(`在 ${profile} 配置档执行 Kotlin 结构搜索并检查缓存文件`);
			await fixture.configure(profile);
			const client = await rpc(t, ["--profile", profile, ...fixture.args, "--no-session", "--tools", "ast_grep"], {
				env: {
					...fixture.env,
					PI_GRAMMARS_URL: grammar.url.origin,
					XDG_CACHE_HOME: nodePath.join(t.dir, "xdg-cache"),
				},
			});
			await sendPrompt(t, client, `cache-${profile}`, "Search the sample Kotlin file");
			await client.close();
			t.equal(requests.length, profiles.indexOf(profile) + 1);
			const download = requests.at(-1);
			t.check(
				download && /\/kotlin-[\da-f]+\.wasm\.zst$/.test(download),
				"通过受控服务请求 Kotlin 语法资产",
				requests,
			);
			const directory = nodePath.join(root, "profiles", profile, "natives", "grammars");
			const files = await fs.readdir(directory);
			const wasm = nodePath.basename(download, ".zst");
			t.check(
				!files.some(file => file === wasm || file.endsWith(".part")),
				"目标配置档的语法缓存不发布损坏文件，也不留下部分文件",
				files,
			);
			const result = fixture.chats.at(-1);
			t.check(
				result &&
					/kotlin|grammar|unsupported/i.test(toolText(result, "lookup")) &&
					!toolText(result, "lookup").includes("println(123)"),
				"不可用语法没有产生假匹配",
				result && toolText(result, "lookup"),
			);
		}
	}),
];
