import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { type Chat, chatReply, model, onlyFixtureMcp, privacyFixture, reply, systemText } from "./privacy-fixture";
import { runtimeProvider, toolCall } from "./state-provider";

const piTools = ["bash", "edit", "eval", "grep", "read", "task", "todo", "wait", "write"];
const shortPrompt = "You are a coding assistant in OMP.";
const verifyAfterResults = /after collecting .*subagent results.*verify final changes once.*focused checks/i;
const skillName = "privacy-local-skill";
const skillBody = "Manual skill instructions: privacy-body-canary.";
const context = "Project context privacy-context-canary.";
const append = "Additional instructions privacy-append-canary.";

async function extension(t: Context) {
	const file = path.join(t.dir, "privacy-extension.ts");
	const marker = path.join(t.dir, "privacy-extension-loaded");
	await Bun.write(
		file,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "extension ran");
export default function () {}`,
	);
	return { file, marker };
}

function checkPi(t: Context, chat: Chat) {
	t.equal(chat.tools?.map(tool => tool.function.name).sort(), piTools);
	const system = systemText(chat);
	t.check(system.includes(shortPrompt), "模型收到 PI 短基础提示", system);
	t.check(!JSON.stringify(chat.messages).includes(skillName), "PI 普通消息不携带自动技能目录", system);
}

export default [
	test("PI 首轮精简指引并保留九工具参数", async (t: Context) => {
		// Match the isolated prompt capture rather than measuring optional model selectors or project context.
		const fixture = await privacyFixture(t, {
			settings: {
				edit: { mode: "sloppy" },
				task: { perCallModel: "off", isolation: { enabled: false }, crossInstance: false },
			},
		});
		for (const args of [["--tools", piTools.join(",")], ["--pi"]]) {
			const result = await fixture.prompt("Reply OK.", {
				args: [
					...args,
					"--no-session",
					"--no-title",
					"--untrusted-project",
					"--no-skills",
					"--no-context-files",
					"--no-rules",
					"--no-judge",
					"--no-spotlight",
					"--no-prewalk",
					"--no-lsp",
				],
			});
			t.equal(result.code, 0);
		}
		const [ordinary, pi] = fixture.chats;
		checkPi(t, pi!);
		for (const system of [systemText(ordinary!), systemText(pi!)]) {
			t.check(
				/verify every code change after your last edit.*except to reproduce bugs or diagnose issues/i.test(system),
				"主代理可先复现和诊断，最后一次编辑后仍须验证",
				system,
			);
			t.check(
				/missing input, authorization or an unavailable dependency prevents further progress/i.test(system) &&
					/avoid futile retries.*checks attempted.*unverified.*unblock.*do not claim completion or a pass/i.test(system),
				"无法继续时主代理停止无效重试，报告验证缺口和恢复条件，不宣称通过",
				system,
			);
		}
		const main = systemText(pi!);
		t.check(
			/simple tasks and direct lookups yourself/i.test(main) &&
				/delegate substantial independent work by scope.*`task`.*saves time or context/i.test(main),
			"主代理自行处理简单查询，仅在节省时间或上下文时分派较大的独立任务",
			main,
		);
		t.check(
			main.includes("Parallelize independent calls") && /all requested outputs/i.test(main),
			"主代理并行处理独立操作并完整交付",
			main,
		);
		t.check(
			/target files\/symbols directly.*prefer file tools.*bash/i.test(main),
			"从已知目标直接入手，优先使用专用文件工具",
			main,
		);
		t.check(
			/read for directories.*bash for file names.*grep for file contents/i.test(main),
			"主代理区分目录、文件名和文件内容的查找工具",
			main,
		);
		t.check(
			/role.*`task`.*`tasks\[\]\.agent`/i.test(main),
			"主代理通过 task 的每项 agent 参数选择角色",
			main,
		);
		t.check(
			/reuse evidence and calculations/i.test(main) &&
				/recheck sources only.*gaps.*conflicts.*changes.*required/i.test(main) &&
				verifyAfterResults.test(main),
			"主代理复用计算结果，仅按需补查来源，汇总后统一验证改动",
			main,
		);
		t.check(
			/user's specified tools, order, arguments and scope/i.test(main) &&
				/requested format.*for code changes, always report check results and gaps/i.test(main),
			"代码改动保留验证汇报，非代码交付尊重指定回复格式",
			main,
		);
		for (const tool of pi!.tools!) {
			const { name, description, parameters } = tool.function;
			const original = ordinary!.tools?.find(item => item.function.name === name)?.function;
			t.equal(parameters, original?.parameters);
			t.check(description.trim().length > 0, `${name} 保留使用指引`, name);
			if (name === "bash") {
				t.check(!description.includes("o2ctl services add"), "打印模式不提示接管后台进程", description);
				t.check(
					/notify.*regex.*matching output lines.*doesn't background/i.test(description) &&
						/ready.*log.*regex.*port.*both must pass.*ready\.timeout.*30s/i.test(description),
					"后台通知只报告匹配行，服务就绪条件同时设置时须全部满足",
					description,
				);
			}
			if (name === "eval") {
				t.check(/(?:^|\s)A cell that reaches its deadline/m.test(description), "超时说明独立成句", description);
			}
			if (name === "grep") {
				t.check(
					/exclude with `!glob`.*skip.*paginates by matching files, not lines/is.test(description),
					"说明排除语法和按命中文件分页",
					description,
				);
			}
			if (name === "task") {
				const example = description.split("\n").find(line => line.startsWith("{"));
				t.check(example, "PI 提供可直接使用的批量派工示例", description);
				const { context, wake, tasks } = JSON.parse(example) as {
					context: string;
					wake: string;
					tasks: { name: string; task: string }[];
				};
				t.check(context && wake === "all" && tasks.length === 2, "共享说明与两项任务在同一批中提交", example);
				for (const scope of ["CLI", "SDK"]) {
					const item = tasks.find(entry => entry.task.includes(scope));
					t.check(item?.name?.toUpperCase().includes(scope), "仅凭回执中的代理名可区分任务范围", tasks);
				}
			}
			if (name === "wait") {
				t.check(
					/only for.*truncat.*conflict/i.test(description) && /`read`.*URI/.test(description),
					"仅在现有输出不够用、被截断或有冲突时按原地址补读日志",
					description,
				);
			}
			if (name === "todo") {
				t.check(
					/\bcomplex\b/i.test(description) && /\bexplicit/i.test(description) && !/3\+/.test(description),
					"PI 仅建议为复杂任务或明确要求建立待办，不按固定步数触发",
					description,
				);
				t.check(
					/init.*replaces the list.*resets statuses/i.test(description) &&
						/exact latest title.*call `view`.*then retry/i.test(description) &&
						/keep completed tasks.*append.*items.*optional.*phase.*rm.*obsolete open/i.test(description),
					"区分重建和修订清单，标题未命中时先查再重试",
					description,
				);
			}
		}
		const size = Buffer.byteLength(JSON.stringify(pi));
		t.check(size < 13_000, "隔离项目的 PI 首轮完整请求小于 13,000 字节", {
			size,
			system: Buffer.byteLength(systemText(pi!)),
			tools: pi!.tools!.map(({ function: tool }) => [tool.name, Buffer.byteLength(JSON.stringify(tool))]),
		});
	}),
	test("PI 的搜索和精确读取示例可直接执行并遵守范围", async (t: Context) => {
		const fixture = await privacyFixture(t, {
			respond(chat, count) {
				const name = count === 1 ? "grep" : "read";
				if (count > 2) return chatReply(reply);
				const description = chat.tools?.find(tool => tool.function.name === name)?.function.description;
				const example = description?.match(/`(\{[^`]+\})`/)?.[1];
				if (!example) throw new Error(`Missing ${name} example`);
				return chatReply("", { name, args: JSON.parse(example) });
			},
		});
		await Bun.write(path.join(t.cwd, "src", "client", "api.ts"), "fetchUser();\nfetchUserById();\n");
		await Bun.write(path.join(t.cwd, "src", "api.test.ts"), "fetchUser();\n");
		await Bun.write(path.join(t.cwd, "notes.txt"), "outside\n".repeat(20) + "one\ntwo\nthree\nfour\noutside\n");
		const result = await fixture.prompt("Run both examples.", { args: ["--pi", "--no-session"] });
		t.equal(result.code, 0);
		const outputs = fixture.chats.at(-1)!.messages.filter(message => message.role === "tool");
		const hits = JSON.stringify(outputs[0]?.content);
		t.check(
			hits.includes("api.ts") &&
				hits.includes("fetchUser()") &&
				!hits.includes("fetchUserById") &&
				!hits.includes("api.test.ts"),
			"搜索仅匹配范围内的完整标识符",
			hits,
		);
		t.equal(outputs[1]?.content, "one\ntwo\nthree\nfour\n");
	}),
	test("PI 写入示例可直接用于创建含换行的文件", async (t: Context) => {
		const fixture = await privacyFixture(t, {
			respond(chat, count) {
				if (count !== 1) return chatReply(reply);
				const text = chat.tools?.find(tool => tool.function.name === "write")?.function.description;
				const example = text?.match(/`(\{[^`]+\})`/)?.[1];
				if (!example) return chatReply("Missing write example");
				const args = JSON.parse(example);
				if (args.path !== "a.ts") return chatReply("Unexpected write target");
				return chatReply("", { name: "write", args });
			},
		});
		const result = await fixture.prompt("Create a.ts using the write example.", { args: ["--pi", "--no-session"] });
		t.equal(result.code, 0);
		t.equal(await Bun.file(path.join(t.cwd, "a.ts")).text(), "export const n = 1;\n");
	}),
	test("PI 使用九项工具与短基础提示，保留项目上下文并直接搜索代码", async (t: Context) => {
		const fixture = await privacyFixture(t, {
			reviewer: true,
			settings: {
				task: { perCallModel: "on", agentModelOverrides: { scout: `privacy-loopback/reviewer,${model}` } },
			},
			respond(_chat, count) {
				return count === 1
					? chatReply("", { name: "grep", args: { pattern: "\\bmaxRetries\\b", path: "src/**/*.ts" } })
					: chatReply(reply);
			},
		});
		await Bun.write(path.join(t.cwd, "src", "config.ts"), "// Request policy\nexport const maxRetries = 3;\n");
		await Bun.write(path.join(t.cwd, "src", "legacy.ts"), "export const maxRetriesLegacy = 7;\n");
		await Bun.write(path.join(t.cwd, "src", "old.js"), "export const maxRetries = 9;\n");
		await Bun.write(path.join(t.cwd, "AGENTS.md"), context);
		await Bun.write(path.join(t.cwd, ".omp", "APPEND_SYSTEM.md"), append);
		const skill = path.join(t.cwd, ".omp", "skills", skillName, "SKILL.md");
		await Bun.write(skill, `---\nname: ${skillName}\ndescription: A visible fixture skill\n---\n${skillBody}\n`);
		const result = await fixture.prompt("Find the configured retry count in src.", {
			args: ["--pi", "--skill", skill, "--no-session"],
			env: { OMP_OFFLINE: "1", PI_AUTO_QA: "1" },
		});
		t.equal(result.code, 0);
		t.check(result.stdout.includes(reply), "用户收到模拟模型的回复", result);
		t.equal(fixture.chats.length, 2);
		const match = JSON.stringify(fixture.chats[1]!.messages.find(message => message.role === "tool")?.content);
		t.check(
			match?.includes("config.ts") && /\*2[|:]export const maxRetries = 3;/.test(match),
			"主代理直接用 grep 得到文件名、行号和匹配内容",
			match,
		);
		t.check(!match.includes("legacy.ts") && !match.includes("old.js"), "精确搜索排除同前缀标识符及非 TS 文件", match);
		const chat = fixture.chats[0]!;
		t.equal(chat.model, "fixture");
		checkPi(t, chat);
		const task = chat.tools?.find(tool => tool.function.name === "task")?.function.description;
		const agents = task?.split("\n");
		const scout = agents?.find(line => line.startsWith("scout"));
		const reviewer = agents?.find(line => line.startsWith("reviewer"));
		t.check(
			scout?.includes("grep") && !scout.includes("bash") && reviewer?.includes("bash"),
			"派工前能区分只用搜索工具的 scout 和能执行命令的 reviewer",
			task,
		);
		t.check(
			scout?.includes(`privacy-loopback/reviewer > ${model}`) && scout.includes("omit `model`"),
			"PI 按配置顺序列出 scout 的候选模型，提示派工时省略冲突的 model 参数",
			task,
		);
		const messages = JSON.stringify(chat.messages);
		t.check(messages.includes(context) && messages.includes(append), "PI 保持项目上下文与追加提示", messages);
		t.check(
			!messages.includes("privacy-body-canary") && !messages.includes("report_issue"),
			"PI 不自动注入技能正文或自动上报指引",
			messages,
		);
	}),
	test("PI 主会话能创建待办、查看进度并逐项完成", async (t: Context) => {
		const steps = [
			toolCall("plan", "todo", { op: "init", items: ["Review changes", "Run checks"] }),
			toolCall("review", "todo", { op: "done", task: "Review changes" }),
			toolCall("progress", "todo", { op: "view" }),
			toolCall("finish", "todo", { op: "done", task: "Run checks" }),
		];
		const fixture = await runtimeProvider(t, () => {
			const next = steps.shift();
			return next ? [next] : reply;
		});
		const result = await t.cli([...fixture.args, "--pi", "--no-session", "-p", "Track review and checks"], {
			env: fixture.env,
		});
		t.check(result.code === 0 && result.stdout.includes(reply), "PI 完成待办操作并回复", result);
		const messages = fixture.chats.at(-1)!.messages;
		const progress = JSON.stringify(messages.find(message => message.tool_call_id === "progress")?.content);
		t.check(
			progress?.includes("[X] Review changes") && progress.includes("[ ] Run checks"),
			"查看清单时第一项已完成，第二项仍待办",
			progress,
		);
		const finished = messages.find(message => message.tool_call_id === "finish")?.content;
		t.check(JSON.stringify(finished)?.includes("2/2 done, 0 open"), "两项待办均已完成", finished);
	}),
	test("普通会话恢复为 PI 后重新选择本次提示、工具和技能策略", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const { file, marker } = await extension(t);
		await Bun.write(path.join(t.cwd, ".omp", "settings.json"), JSON.stringify({ extensions: [file] }));
		await Bun.write(
			path.join(t.cwd, ".omp", "skills", skillName, "SKILL.md"),
			`---\nname: ${skillName}\ndescription: A visible fixture skill\n---\n${skillBody}\n`,
		);
		const ordinary = await fixture.prompt("Summarize this project.", { env: { PI_AUTO_QA: "1" } });
		t.check(ordinary.code === 0 && ordinary.stdout.includes(reply), "普通会话正常完成", ordinary);
		t.equal(fixture.chats.length, 1);
		const previous = fixture.chats[0]!;
		const previousMessages = JSON.stringify(previous.messages);
		t.check(
			!systemText(previous).includes(shortPrompt) && previousMessages.includes(skillName),
			"普通启动保留普通提示和技能目录",
			previousMessages,
		);
		t.check(!JSON.stringify(previous).includes("report_issue"), "显式打开 Auto-QA 也不提供问题上报", previous);
		t.equal(await Bun.file(marker).exists(), true);
		await Bun.file(marker).delete();
		t.step("以 PI 恢复相同会话并继续同一模型");
		const resumed = await fixture.prompt("Privacy resumed turn", { args: ["--pi", "-c"] });
		t.check(resumed.code === 0 && resumed.stdout.includes(reply), "PI 恢复后完成下一轮", resumed);
		t.equal(fixture.chats.length, 2);
		checkPi(t, fixture.chats[1]!);
		t.check(
			JSON.stringify(fixture.chats[1]!.messages).includes(reply),
			"PI 请求含上一轮的回复，确实恢复原会话",
			fixture.chats[1]!.messages,
		);
		t.equal(await Bun.file(marker).exists(), false);
	}),
	test("PI 模式在需求模式临时换工具，重新加载技能后仍须手动选择", async (t: Context) => {
		const { file, marker } = await extension(t);
		await Bun.write(path.join(t.cwd, ".omp", "settings.json"), JSON.stringify({ extensions: [file] }));
		const refreshName = "privacy-reloaded-skill";
		const refreshBody = "Privacy reloaded skill instructions canary.";
		const fixture = await privacyFixture(t, {
			settings: { launch: { enabled: true } },
			respond(chat, count) {
				const last = JSON.stringify(chat.messages.findLast(message => message.role === "user")?.content);
				if (last?.includes("What is 17 times 23?")) return chatReply("391");
				return chatReply(`Privacy terminal reply ${count}.`);
			},
		});
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--pi", "--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
			{
				cols: 120,
				env: fixture.env({ OMP_OFFLINE: "1" }),
			},
		);
		async function submit(text: string) {
			await ui.paste(text);
			await ui.wait(text, 6_000);
			await ui.keys("enter");
		}
		async function turn(text: string) {
			const before = fixture.chats.length;
			await submit(text);
			let index = -1;
			await t.wait(
				() => {
					index = fixture.chats.findIndex(
						(chat, i) =>
							i >= before &&
							chat.messages.some(
								message => message.role === "user" && JSON.stringify(message.content).includes(text),
							),
					);
					return index >= 0;
				},
				`模型实际收到 ${text}`,
				7_000,
			);
			await ui.wait(`Privacy terminal reply ${index + 1}.`, 7_000);
			return fixture.chats[index]!;
		}
		await ui.wait(/π-debug[12]/, 7_000);
		const initial = await turn("Summarize the project.");
		t.equal(initial.tools?.map(tool => tool.function.name).sort(), piTools);
		const bash = initial.tools?.find(tool => tool.function.name === "bash")?.function.description;
		t.check(bash?.includes("o2ctl services add"), "启用服务的交互模式保留后台进程接管指引", bash);
		await submit("/requirements");
		await ui.wait("/requirements mode enabled", 6_000);
		const restricted =
			(await turn("Draft requirements for the project.")).tools?.map(tool => tool.function.name).sort() ?? [];
		t.check(
			restricted.includes("read") &&
				restricted.includes("todo") &&
				restricted.includes("write") &&
				!restricted.includes("bash") &&
				!restricted.includes("grep") &&
				!restricted.includes("eval"),
			"需求模式临时收窄主代理工具",
			restricted,
		);
		await submit("/requirements");
		await ui.wait("/requirements mode disabled.", 6_000);
		t.step("新建技能并重载，在输入框补全并手动调用");
		await Bun.write(
			path.join(t.cwd, ".omp", "skills", refreshName, "SKILL.md"),
			`---\nname: ${refreshName}\ndescription: Reloaded fixture skill\n---\n${refreshBody}\n`,
		);
		await submit("/reload");
		await ui.wait("Reloaded", 6_000);
		const after = await turn("Summarize the updated project.");
		checkPi(t, after);
		t.check(
			!JSON.stringify(after.messages).includes(refreshName) && !JSON.stringify(after.messages).includes(refreshBody),
			"新技能不自动发送给模型",
			after.messages,
		);
		const before = fixture.chats.length;
		await ui.type("/skill:privacy-reloaded");
		await ui.wait(refreshName, 6_000);
		await ui.keys("tab");
		await ui.keys("enter");
		let manualIndex = -1;
		await t.wait(
			() => {
				manualIndex = fixture.chats.findIndex(
					(chat, i) => i >= before && JSON.stringify(chat.messages).includes(refreshBody),
				);
				return manualIndex >= 0;
			},
			"模型收到手动选择的新技能正文",
			7_000,
		);
		await ui.wait(`Privacy terminal reply ${manualIndex + 1}.`, 7_000);
		const manual = fixture.chats[manualIndex]!;
		t.check(JSON.stringify(manual.messages).includes(refreshBody), "补全选中的新技能正文被实际发送", manual.messages);
		t.equal(manual.tools?.map(tool => tool.function.name).sort(), piTools);
		t.equal(await Bun.file(marker).exists(), false);
		await ui.close();
	}),
	delegationTest("PI 子代理默认只得到五个基础工具并能直接搜索代码"),
	delegationTest("PI 显式只读子代理保留工具限制并与主代理共用工具说明", ["grep", "read"]),
];

function delegationTest(title: string, tools?: string[]) {
	return test(title, async (t: Context) => {
		const worker = "privacy-worker";
		const assignment = "Find the request timeout in src.";
		await Bun.write(path.join(t.cwd, "src", "client.ts"), "// Request timeout\nconst timeoutMs = 1500;\n");
		const role = "Privacy role instruction for the delegated worker.";
		const resultText = "Privacy worker returned its isolated result.";
		const baseOverride = "Privacy main-only system instruction.";
		const fixture = await privacyFixture(t, {
			settings: {
				task: { workerThreads: 0, batch: false, completionProbe: false, isolation: { enabled: false } },
			},
			respond(chat, count) {
				if (count === 1) {
					return chatReply("", {
						name: "task",
						args: { name: "Fixture review", agent: worker, task: assignment, solutionSpace: "Read only" },
					});
				}
				if (systemText(chat).includes(role)) {
					if (chat.messages.some(message => message.role === "tool")) return chatReply(resultText);
					return chatReply("", { name: "grep", args: { pattern: "timeoutMs\\s*=", path: "src" } });
				}
				return chatReply(reply);
			},
		});
		await Bun.write(
			path.join(t.cwd, ".omp", "agents", `${worker}.md`),
			`---\nname: ${worker}\ndescription: Fixture privacy worker\nmodel: ${model}\n${tools ? `tools: ${tools.join(", ")}\n` : ""}blocking: true\n---\n${role}\n`,
		);
		await Bun.write(path.join(t.cwd, "AGENTS.md"), context);
		await Bun.write(path.join(t.cwd, ".omp", "RULES.md"), "Shared delegation rule canary.");
		const result = await fixture.prompt("Delegate the fixture review", {
			args: ["--pi", "--system-prompt", baseOverride, "--no-session"],
		});
		t.check(result.code === 0 && result.stdout.includes(reply), "派工后的主代理回复成功", result);
		const main = fixture.chats[0];
		t.equal(main?.tools?.map(tool => tool.function.name).sort(), piTools);
		const children = fixture.chats.filter(chat => systemText(chat).includes(role));
		t.check(children.length > 0, "模拟端收到了指定角色的真实派工请求", fixture.chats);
		for (const child of children) {
			t.equal(
				child.tools?.map(tool => tool.function.name).sort() ?? [],
				tools ?? ["bash", "edit", "grep", "read", "write"],
			);
			for (const { function: tool } of child.tools!) {
				const parent = main!.tools!.find(item => item.function.name === tool.name);
				t.equal(tool.description, parent!.function.description);
			}
			const system = systemText(child);
			t.check(!system.includes("tasks[].agent"), "子代理不接收主代理的角色选择指引", system);
			if (tools) continue;
			const bash = child.tools!.find(tool => tool.function.name === "bash")!.function.description;
			if (process.platform === "win32") {
				t.check(
					system.includes("--version") && system.includes("WindowsApps"),
					"Windows 子代理获知如何排除不可用的解释器别名",
					system,
				);
			}
			t.check(
				/MUST run (?:it )?in the foreground/.test(system) && !/(?<!NEVER )`wait`/.test(system),
				"子代理系统提示要求前台取得结果，不引导调用未授权的 wait",
				system,
			);
			t.check(!/(?<!NEVER )`wait`|\b(?:use|call|invoke) wait\b/i.test(bash), "Bash 说明不要求调用 wait", bash);
		}
		const match = JSON.stringify(children.at(-1)!.messages.find(message => message.role === "tool")?.content);
		t.check(
			match?.includes("client.ts") && /\*2[|:]const timeoutMs = 1500;/.test(match),
			"子代理直接用 grep 正则搜索并收到命中行",
			match,
		);
		const child = children[0]!;
		const childSystem = systemText(child);
		t.check(
			!childSystem.includes(context) &&
				/<project-context>.*Shared delegation rule canary\..*<\/project-context>/s.test(childSystem),
			"子代理排除 AGENTS.md，仍在项目上下文中收到共用规则",
			childSystem,
		);
		t.check(
			childSystem.includes("verification is main agent's job") &&
				!verifyAfterResults.test(childSystem) &&
				!childSystem.includes("except to reproduce bugs") &&
				!childSystem.includes("avoid futile retries"),
			"默认及受限子代理仅在受托时验证，不承担主代理的汇总验证",
			childSystem,
		);
		t.check(
			childSystem.includes(role) && !childSystem.includes(baseOverride),
			"子代理保留自身角色，不继承主代理显式基础提示",
			childSystem,
		);
		if (tools) {
			t.check(!childSystem.includes(shortPrompt), "显式声明工具的子代理保留原基础提示", childSystem);
		} else {
			t.check(
				childSystem.includes("Verify only if assigned") &&
					!childSystem.includes("Verify changes with focused checks"),
				"默认 PI 基础提示不再要求子代理自行验证",
				childSystem,
			);
			t.check(
				childSystem.includes(shortPrompt) && !childSystem.includes("Use its `browser` helper"),
				"默认 PI 子代理收到与获授权工具相符的短提示",
				childSystem,
			);
		}
		const childMessages = JSON.stringify(child.messages);
		t.check(childMessages.includes(assignment), "子代理收到实际派工任务", childMessages);
		t.check(
			fixture.chats.some(
				chat =>
					systemText(chat).includes(baseOverride) &&
					!systemText(chat).includes(shortPrompt) &&
					chat.messages.some(
						message => message.role === "tool" && JSON.stringify(message.content).includes(resultText),
					),
			),
			"主代理收到实际子代理结果",
			fixture.chats,
		);
	});
}
