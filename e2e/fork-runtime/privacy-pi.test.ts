import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { type Chat, chatReply, model, onlyFixtureMcp, privacyFixture, reply, systemText } from "./privacy-fixture";

const sevenTools = ["bash", "edit", "eval", "read", "task", "wait", "write"];
const shortPrompt = "You are a coding assistant in OMP.";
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
	t.equal(chat.tools?.map(tool => tool.function.name).sort(), sevenTools);
	const system = systemText(chat);
	t.check(system.includes(shortPrompt), "模型收到 PI 短基础提示", system);
	t.check(!JSON.stringify(chat.messages).includes(skillName), "PI 普通消息不携带自动技能目录", system);
}

export default [
	test(
		"PI 拒绝覆盖工具、计划、结构化输出和扩展，且不创建会话或执行扩展",
		async (t: Context) => {
			const fixture = await privacyFixture(t);
			const { file, marker } = await extension(t);
			const sessions = path.join(t.dir, "rejected-sessions");
			const schema = path.join(t.dir, "output.schema.json");
			await Bun.write(schema, JSON.stringify({ type: "object", properties: { answer: { type: "string" } } }));
			for (const override of [
				["--no-tools"],
				["--tools", "read"],
				["--plan-yolo"],
				["--output-schema", schema],
				["--extension", file],
				["-e", file],
				["--trusted-extension", file],
				["--hook", file],
			]) {
				for (const flags of [
					["--pi", ...override],
					[...override, "--pi"],
				]) {
					t.step(`拒绝 ${flags.join(" ")}`);
					const result = await fixture.run(["--session-dir", sessions, "-p", ...flags, "inspect logs"]);
					t.equal(result.code, 2);
					t.equal(result.stdout, "");
					t.check(
						result.stderr.includes("--pi") && result.stderr.includes(override[0]!),
						"stderr 指出 PI 与指定参数冲突",
						result.stderr,
					);
				}
			}
			for (const flags of [
				["-e", file, "--output-schema", "--pi", "inspect logs"],
				["-e", file, "--thinking", "--pi", "inspect logs"],
				["--pi", "--extension"],
			]) {
				const result = await fixture.run(["--session-dir", sessions, "-p", ...flags]);
				t.equal(result.code, 2);
				t.check(result.stderr.includes("--pi"), "缺值时仍拒绝 PI 冲突", result.stderr);
			}
			t.equal(await Bun.file(marker).exists(), false);
			t.equal(
				await fs.readdir(sessions).catch(error => {
					if (error.code === "ENOENT") return [];
					throw error;
				}),
				[],
			);
			t.equal(fixture.chats, []);
		},
		{ timeoutMs: 60_000 },
	),
	...[
		{ name: "普通", offline: false, company: false },
		{ name: "单次离线", offline: true, company: false },
		{ name: "内网", offline: false, company: true },
		{ name: "内网与单次离线并用", offline: true, company: true },
	].map(({ name, offline, company }) =>
		test(`PI 在${name}模式只给模型七项工具与短基础提示`, async (t: Context) => {
			const fixture = await privacyFixture(t);
			await Bun.write(path.join(t.cwd, "AGENTS.md"), context);
			await Bun.write(path.join(t.cwd, ".omp", "APPEND_SYSTEM.md"), append);
			const skill = path.join(t.cwd, ".omp", "skills", skillName, "SKILL.md");
			await Bun.write(skill, `---\nname: ${skillName}\ndescription: A visible fixture skill\n---\n${skillBody}\n`);
			const result = await fixture.prompt("Privacy tool surface fixture", {
				args: ["--pi", "--skill", skill, ...(offline ? ["--offline"] : []), "--no-session"],
				env: { ...(company ? { OMP_OFFLINE: "1" } : {}), PI_AUTO_QA: "1" },
			});
			t.equal(result.code, 0);
			t.check(result.stdout.includes(reply), "用户收到模拟模型的回复", result);
			t.equal(fixture.chats.length, 1);
			const chat = fixture.chats[0]!;
			t.equal(chat.model, "fixture");
			checkPi(t, chat);
			const messages = JSON.stringify(chat.messages);
			t.check(messages.includes(context) && messages.includes(append), "PI 保持项目上下文与追加提示", messages);
			t.check(
				!messages.includes("privacy-body-canary") && !messages.includes("report_issue"),
				"PI 不自动注入技能正文或自动上报指引",
				messages,
			);
		}),
	),
	test("普通会话恢复为 PI 后重新选择本次提示、工具和技能策略；分隔符后的 --pi 保持普通文本", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const { file, marker } = await extension(t);
		await Bun.write(path.join(t.cwd, ".omp", "settings.json"), JSON.stringify({ extensions: [file] }));
		await Bun.write(
			path.join(t.cwd, ".omp", "skills", skillName, "SKILL.md"),
			`---\nname: ${skillName}\ndescription: A visible fixture skill\n---\n${skillBody}\n`,
		);
		t.step("普通会话发送字面 --pi，记录真实模型输入作为对照");
		const ordinary = await fixture.prompt("--pi", { args: ["--"], env: { PI_AUTO_QA: "1" } });
		t.check(ordinary.code === 0 && ordinary.stdout.includes(reply), "普通会话正常完成", ordinary);
		t.equal(fixture.chats.length, 1);
		const previous = fixture.chats[0]!;
		const previousMessages = JSON.stringify(previous.messages);
		t.check(
			previous.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("--pi")),
			"字面 --pi 送入模型用户消息",
			previous.messages,
		);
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
	test("PI 模式只允许需求模式临时换工具，重新加载技能后仍须手动选择", async (t: Context) => {
		const { file, marker } = await extension(t);
		await Bun.write(path.join(t.cwd, ".omp", "settings.json"), JSON.stringify({ extensions: [file] }));
		const refreshName = "privacy-reloaded-skill";
		const refreshBody = "Privacy reloaded skill instructions canary.";
		const fixture = await privacyFixture(t, {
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
		t.step("从主会话尝试切换到不允许的工作模式");
		await submit("/team");
		await ui.wait("/team is unavailable in a --pi session.", 6_000);
		await submit("/plan");
		await ui.wait("Plan mode is unavailable in a --pi session.", 6_000);
		t.equal(fixture.chats, []);
		t.equal((await turn("Probe baseline PI tools")).tools?.map(tool => tool.function.name).sort(), sevenTools);
		await submit("/requirements");
		await ui.wait("/requirements mode enabled", 6_000);
		const restricted = (await turn("Probe requirements tools")).tools?.map(tool => tool.function.name).sort() ?? [];
		t.check(
			restricted.includes("read") &&
				restricted.includes("write") &&
				!restricted.includes("bash") &&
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
		const after = await turn("Probe tools and context after reload");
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
		t.equal(manual.tools?.map(tool => tool.function.name).sort(), sevenTools);
		t.equal(await Bun.file(marker).exists(), false);
		await ui.close();
	}),
	test("PI 仅通过明确的技能命令向模型发送所选技能正文", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const skillDir = path.join(t.cwd, ".omp", "skills");
		const otherBody = "Privacy unselected skill body.";
		await Bun.write(
			path.join(skillDir, skillName, "SKILL.md"),
			`---\nname: ${skillName}\ndescription: Selected fixture skill\n---\n${skillBody}\n`,
		);
		await Bun.write(
			path.join(skillDir, "privacy-unselected", "SKILL.md"),
			`---\nname: privacy-unselected\ndescription: Unselected fixture skill\n---\n${otherBody}\n`,
		);
		const ordinaryText = `Read skill://${skillName} if it is available.`;
		const plain = await fixture.prompt(ordinaryText, { args: ["--pi"] });
		t.check(plain.code === 0 && plain.stdout.includes(reply), "普通用户消息成功发出", plain);
		t.equal(fixture.chats.length, 1);
		const messages = JSON.stringify(fixture.chats[0]!.messages);
		t.check(!messages.includes(skillBody) && !messages.includes(otherBody), "仅提及技能路径不加载技能正文", messages);
		const manual = await fixture.prompt(`/skill:${skillName} Explain the fixture`, { args: ["--pi", "-c"] });
		t.check(manual.code === 0 && manual.stdout.includes(reply), "通过恢复会话手动调用技能后收到回复", manual);
		t.equal(fixture.chats.length, 2);
		const selected = fixture.chats[1]!;
		const selectedMessages = JSON.stringify(selected.messages);
		t.check(
			selectedMessages.includes(skillBody) && !selectedMessages.includes(otherBody),
			"实际只发送所选择的技能正文",
			selectedMessages,
		);
		t.equal(selected.tools?.map(tool => tool.function.name).sort(), sevenTools);
	}),
	...([false, true] as const).map(enabled =>
		test(`PI ${enabled ? "没有 Tern 会话时不改用其他浏览器" : "不替用户开启已禁用的浏览器"}`, async (t: Context) => {
			// Explicit Tern target discovery does not launch a browser or navigate any page.
			const fixture = await privacyFixture(t, {
				settings: { browser: { enabled, relay: false } },
				respond(_chat, count) {
					return count === 1
						? chatReply("", {
								name: "eval",
								args: {
									language: "js",
									code: `if (typeof browser === "undefined") console.log("Privacy browser disabled");
else {
	try { await browser.targets({ app: "tern" }); console.log("Unexpected browser targets"); }
	catch (error) { console.log(String(error)); }
}`,
								},
							})
						: chatReply(reply);
				},
			});
			const result = await fixture.prompt("Check browser availability without navigation", {
				args: ["--pi", "--no-session", "--approval-mode", "yolo"],
				env: { OMP_OFFLINE: "1", PI_BROWSER_RELAY: "0" },
			});
			t.check(result.code === 0 && result.stdout.includes(reply), "执行 eval 后完成回复", result);
			const outputs = fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "tool"));
			const text = JSON.stringify(outputs);
			const expected = enabled ? "requires running inside a Tern pane" : "Privacy browser disabled";
			t.check(text.includes(expected) && !text.includes("Unexpected browser targets"), expected, outputs);
		}),
	),
	...([false, true] as const).map(explicit =>
		test(`PI 子代理${explicit ? "显式声明空工具列表时不补发工具" : "未声明工具时只得到四个基础工具"}`, async (t: Context) => {
			const worker = "privacy-worker";
			const assignment = "Review the synthetic privacy fixture assignment.";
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
					if (systemText(chat).includes(role)) return chatReply(resultText);
					return chatReply(reply);
				},
			});
			await Bun.write(
				path.join(t.cwd, ".omp", "agents", `${worker}.md`),
				`---\nname: ${worker}\ndescription: Fixture privacy worker\nmodel: ${model}\nblocking: true\n${explicit ? "tools: []\n" : ""}---\n${role}\n`,
			);
			const result = await fixture.prompt("Delegate the fixture review", {
				args: ["--pi", "--system-prompt", baseOverride, "--no-session"],
			});
			t.check(result.code === 0 && result.stdout.includes(reply), "派工后的主代理回复成功", result);
			const main = fixture.chats[0];
			t.equal(main?.tools?.map(tool => tool.function.name).sort(), sevenTools);
			const children = fixture.chats.filter(chat => systemText(chat).includes(role));
			t.check(children.length > 0, "模拟端收到了指定角色的真实派工请求", fixture.chats);
			for (const child of children) {
				t.equal(
					child.tools?.map(tool => tool.function.name).sort() ?? [],
					explicit ? [] : ["bash", "edit", "read", "write"],
				);
			}
			const child = children[0]!;
			const childSystem = systemText(child);
			t.check(
				childSystem.includes(role) && !childSystem.includes(baseOverride),
				"子代理保留自身角色，不继承主代理显式基础提示",
				childSystem,
			);
			if (!explicit)
				t.check(
					childSystem.includes(shortPrompt) && !childSystem.includes("Use its `browser` helper"),
					"默认 PI 子代理收到与获授权工具相符的短提示",
					childSystem,
				);
			const childMessages = JSON.stringify(child.messages);
			t.check(childMessages.includes(assignment), "子代理收到实际派工任务", childMessages);
			t.check(
				fixture.chats.some(
					chat =>
						systemText(chat).includes(baseOverride) &&
						chat.messages.some(
							message => message.role === "tool" && JSON.stringify(message.content).includes(resultText),
						),
				),
				"主代理收到实际子代理结果",
				fixture.chats,
			);
		}),
	),
	test("PI 不隐式启用 max-context 或限制显式系统提示长度", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const end = "Privacy final marker of a long system prompt.";
		const instructions = `${" instructions".repeat(10_000)}\n${end}`;
		const file = path.join(t.dir, "long-system.md");
		await Bun.write(file, instructions);
		const result = await fixture.prompt("Check long user-selected instructions", {
			args: ["--pi", "--system-prompt", file, "--no-session"],
		});
		t.check(
			result.code === 0 && result.stdout.includes(reply),
			"超过 max-context 请求字节上限的显式提示在 PI 中仍可发送",
			result,
		);
		t.equal(fixture.chats.length, 1);
		const system = systemText(fixture.chats[0]!);
		t.check(system.includes(instructions.trimStart()), "模型收到完整的用户文本而非截断版", {
			bytes: Buffer.byteLength(system),
			containsEnd: system.includes(end),
		});
	}),
	...(["--system-prompt", "--system-prompt-template"] as const).map(flag =>
		test(`PI 允许 ${flag} 取代短基础提示`, async (t: Context) => {
			const fixture = await privacyFixture(t);
			const override = "Privacy user-selected base prompt.";
			const file = path.join(t.dir, "privacy-prompt.md");
			await Bun.write(file, override);
			for (const args of [
				["--pi", flag, file],
				[flag, file, "--pi"],
			]) {
				const result = await fixture.prompt("Check explicit prompt override", { args: [...args, "--no-session"] });
				t.check(result.code === 0 && result.stdout.includes(reply), "显式提示与 PI 可并用", result);
			}
			t.equal(fixture.chats.length, 2);
			for (const chat of fixture.chats) {
				const system = systemText(chat);
				t.check(system.includes(override) && !system.includes(shortPrompt), "显式提示替代 PI 基础提示", system);
				t.equal(chat.tools?.map(tool => tool.function.name).sort(), sevenTools);
			}
		}),
	),
];
