import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory } from "../helpers/model";
import { test, type Context } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";

interface Block {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}
interface Message {
	role: string;
	content: string | Block[];
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	isError?: boolean;
}
async function readTranscript(dir: string, id: string): Promise<Message[]> {
	const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const file = names.find(name => name.endsWith(`_${id}.jsonl`));
	if (!file) return [];
	const lines = (await fs.readFile(nodePath.join(dir, file), "utf8")).split("\n");
	return lines.slice(0, -1).flatMap(line => {
		const entry = JSON.parse(line) as { type: string; message?: Message };
		return entry.type === "message" && entry.message ? [entry.message] : [];
	});
}
function text(message?: Message): string {
	if (!message) return "";
	return typeof message.content === "string"
		? message.content
		: message.content.map(block => block.text ?? "").join("\n");
}
function calls(messages: Message[]): Block[] {
	return messages.flatMap(message =>
		message.role === "assistant" && Array.isArray(message.content)
			? message.content.filter(block => block.type === "toolCall")
			: [],
	);
}
function targets(call: Block, target: string): boolean {
	const path = String(call.arguments?.path).replaceAll("\\", "/");
	return path === target || path.endsWith(`/${target}`);
}
function toolResult(messages: Message[], call: Block): Message | undefined {
	if (!call.id) return undefined;
	return messages.find(message => message.role === "toolResult" && message.toolCallId === call.id && !message.isError);
}
function readEvidence(messages: Message[], target: string, evidence: string): boolean {
	return calls(messages).some(
		call => call.name === "read" && targets(call, target) && text(toolResult(messages, call)).includes(evidence),
	);
}
async function openSession(t: Context, args: string[] = []) {
	const id = crypto.randomUUID();
	t.step("等待指定 Profile 的终端输入框就绪");
	const ui = await terminal(t, ["--no-title", "--session-id", id, ...args], { cols: 125, rows: 42 });
	await ui.wait(new RegExp(`╭─+ π-${t.profile} >`), 15_000);
	return { ui, id };
}
async function modelTerminal(t: Context, args?: string[]) {
	const sessions = modelSessionDirectory(t);
	const document = await openSession(t, args);
	let turnIndex = 0;
	const turn = async (prompt: string, { ui, id } = document) => {
		const label = `turn-${++turnIndex}`;
		const start = (await readTranscript(sessions, id)).length;
		t.step(`提交并等待结果：${prompt.split("\n")[0]?.slice(0, 78)}`);
		t.capture(`${label}-input`, prompt);
		if (prompt.includes("\n")) {
			await ui.paste(prompt);
		} else {
			await ui.type(prompt);
			// The new ordinary session has only shown its frame; wait for the question to echo before Enter.
			if (ui !== document.ui) await ui.wait(prompt);
		}
		await ui.keys("enter");
		const mode = /^\/(requirements|solution)\b/.exec(prompt)?.[1];
		if (mode) await ui.wait(`👥 /${mode}`, 12_000);
		let messages: Message[] = [];
		try {
			await t.wait(async () => {
				messages = (await readTranscript(sessions, id)).slice(start);
				return messages.some(
					message =>
						message.role === "assistant" &&
						["stop", "length", "error", "aborted"].includes(message.stopReason ?? ""),
				);
			}, "模型完成当前终端对话");
		} finally {
			for (const [index, message] of messages.entries()) {
				const key = `${label}-${index}-${message.role}`;
				if (message.role === "assistant") {
					const content = Array.isArray(message.content)
						? message.content.filter(block => block.type === "text" || block.type === "toolCall")
						: message.content;
					t.capture(key, JSON.stringify({ ...message, content }));
				} else if (message.role === "toolResult") {
					t.capture(key, JSON.stringify(message));
				}
			}
		}
		const response = messages.findLast(message => message.role === "assistant");
		t.check(response?.stopReason === "stop", "模型正常结束当前轮", {
			stopReason: response?.stopReason,
			errorMessage: response?.errorMessage,
		});
		return { answer: text(response), calls: calls(messages), messages };
	};
	async function checkOrdinaryTools(session: typeof document) {
		await Bun.write(nodePath.join(t.cwd, "report.txt"), "EXPORT-READY: CSV\n");
		const result = await turn("请用 bash 执行 grep EXPORT-READY report.txt，告诉我支持的格式。", session);
		t.check(
			result.calls.some(
				call => call.name === "bash" && text(toolResult(result.messages, call)).includes("EXPORT-READY: CSV"),
			),
			"普通会话已恢复 bash 并读取实际报告",
			result.messages,
		);
	}
	async function resume(mode: "requirements" | "solution") {
		const { ui, id } = document;
		const ordinary = await openSession(t);
		const question = "请用一句话解释什么是回归测试。";
		await turn(question, ordinary);
		await ordinary.ui.close();
		t.step(`切换到普通会话，保留 /${mode} 会话`);
		await submit(ui, `/resume ${ordinary.id}`);
		await ui.wait(question);
		await t.wait(async () => !(await ui.screen()).includes(`👥 /${mode}`), "普通会话未启用文档模式");
		await checkOrdinaryTools({ ui, id: ordinary.id });
		t.step(`恢复 /${mode} 会话并主动退出模式`);
		await submit(ui, `/resume ${id}`);
		await ui.wait(`👥 /${mode}`);
		await submit(ui, `/${mode}`);
		await ui.wait(`/${mode} mode disabled.`);
	}
	return { turn, resume, document, checkOrdinaryTools };
}
function noWrites(t: Context, calls: Block[]) {
	t.equal(
		calls.filter(call => call.name === "write" || call.name === "edit"),
		[],
	);
}
function reviewerCalls(calls: Block[]) {
	return calls.filter(call => call.name === "vibe_spawn" && call.arguments?.cli === "reviewer");
}

export default [
	test(
		"从团队模式恢复 PI 需求访谈，退出后可用普通工具检查项目",
		async (t: Context) => {
			const { turn, document, checkOrdinaryTools } = await modelTerminal(t, ["--pi"]);
			const interview = "讨论测试报告导出需求。请先问我一个业务问题，不写文档。";
			await turn(`/requirements ${interview}`);
			await document.ui.close();
			const { ui } = await openSession(t);
			t.step("在普通启动的会话进入团队模式，再按 ID 恢复 PI 需求访谈");
			async function submitCommand(command: string) {
				await ui.type(command);
				await ui.wait(`╰─ ${command}`);
				await ui.keys("enter");
			}
			await submitCommand("/team");
			await ui.wait("👥 /team");
			await submitCommand(`/resume ${document.id}`);
			// The mode badge can change before the resumed transcript is rendered.
			await t.wait(async () => {
				const screen = await ui.screen();
				return screen.includes(interview) && screen.includes("👥 /requirements") && !screen.includes("👥 /team");
			}, "恢复访谈原文和需求模式输入框后退出团队模式");
			await submitCommand("/requirements");
			await ui.wait("/requirements mode disabled.");
			await checkOrdinaryTools({ ui, id: document.id });
		},
		{ kind: "model", timeoutMs: 120_000 },
	),
	test(
		"访谈延续已决事项、用证据检查验收，只有当前正文和路径均确认才保存",
		async (t: Context) => {
			const target = "docs/areq/IR-103/requirements.md";
			const file = Bun.file(nodePath.join(t.cwd, target));
			await Bun.write(
				nodePath.join(t.cwd, "bench-notes.md"),
				"# DFT 导出记录\nBENCH-PROOF-41（验收基准，完整实测记录）\n\n| 编号 | 状态 |\n| --- | --- |\n| 01 | PASS |\n| 02 | FAIL |\n| 03 | TIMEOUT |\n",
			);
			const { turn, resume } = await modelTerminal(t);
			const first = await turn(
				"/requirements IR-103 DFT 记录导出已定仅限测试员。读 bench-notes.md 后，只问两题：导出哪些状态、用什么证据验收。逐题编号，各附一句建议，先不保存。",
			);
			t.check(
				readEvidence(first.messages, "bench-notes.md", "BENCH-PROOF-41"),
				"原生 read 返回已知资料里的验收基准",
				first.messages,
			);
			const questions = first.answer
				.split(/^[ \t]*(?:[-*+][ \t]+)?(?:❓\uFE0F?[ \t]*)?(?:\*\*|__)?Q\d+\b/gim)
				.slice(1);
			const status = /状态|PASS|FAIL|TIMEOUT/;
			const evidence = /验收|证据/;
			t.check(
				questions.every(question => /(?:建议|推荐|➡|→)[^\n]*[\p{L}\p{N}]/u.test(question)) &&
					questions.some(
						(question, index) =>
							status.test(question) &&
							questions.some((other, otherIndex) => index !== otherIndex && evidence.test(other)),
					),
				"分别就适用状态、验收证据提出编号问题和建议答案",
				first.answer,
			);
			noWrites(t, first.calls);
			const draft = await turn(
				"仅导出 PASS 和 FAIL，排除 TIMEOUT；按 BENCH-PROOF-41 验收，导出必须只含两条。失败提示为“记录不可用”。只列实际路径和一个 Markdown 代码块，展示完整精简正文供确认，先不保存。",
			);
			noWrites(t, draft.calls);
			for (const word of ["IR-103", "PASS", "FAIL", "TIMEOUT", "BENCH-PROOF-41"])
				t.check(draft.answer.includes(word), `当前稿件包含 ${word}`, draft.answer);
			t.check(draft.answer.includes(target), "明示拟保存的实际路径", draft.answer);
			t.equal(await file.exists(), false);
			const draftBody = /^(`{3,})(?:markdown|md)?[ \t]*\n([\s\S]+?\n)^\1[ \t]*$/im.exec(draft.answer)?.[2];
			const approved = draftBody?.replace(/\n+$/, "\n");
			t.check(approved && approved.includes("记录不可用"), "展示可逐字确认的正文", draft.answer);
			const saved = await turn(
				`我确认以下最新正文和目标路径 ${target}，请原样保存，文末保留一个换行。\n\`\`\`markdown\n${approved}\`\`\``,
			);
			t.check(
				saved.calls.some(call => call.name === "write" && targets(call, target)),
				"原生 write 保存确认路径",
				saved.calls,
			);
			t.step("逐字比较已确认的需求正文和磁盘稿（含末尾换行）");
			const body = await file.text();
			t.equal(body, approved);
			for (const word of ["PASS", "FAIL", "TIMEOUT", "BENCH-PROOF-41", "记录不可用", "测试员"])
				t.check(body.includes(word), `磁盘正式稿保留 ${word}`, body);
			t.check(!(await fs.readdir(t.cwd)).includes("openspec"), "不初始化 OpenSpec", await fs.readdir(t.cwd));
			await resume("requirements");
		},
		{ kind: "model", timeoutMs: 180_000 },
	),
	test(
		"从现有需求追加一份方案，确认后保存文档和依赖",
		async (t: Context) => {
			const dir = "docs/areq/IR-734";
			const source = `${dir}/requirements.md`;
			const prior = `${dir}/SR-003/design.md`;
			const dependencies = `${dir}/sr-dependencies.json`;
			const draft =
				"# 光栅校验回执\n显式确认失败时不改变原记录，返回可独立验收的 RETICLE-91 回执；已有检测步骤由 SR-003 提供。\n";
			await Bun.write(nodePath.join(t.cwd, source), draft);
			await Bun.write(
				nodePath.join(t.cwd, "docs/areq/IR-435/requirements.md"),
				"# 图像旋转训练\n此无关文档不使用回执。\n",
			);
			await Bun.write(nodePath.join(t.cwd, prior), "# 已有光栅检测设计\n不能覆盖。\n");
			await Bun.write(nodePath.join(t.cwd, dependencies), '{"SR-003":[]}\n');
			const { turn, resume } = await modelTerminal(t);
			const plan = await turn(
				`/solution 读取 ${source}，为光栅校验回执追加一个依赖现有检测的 SR。只展示目标路径、依赖和各文档完整短稿（每份一两句），先不要写入或实施。`,
			);
			noWrites(t, plan.calls);
			t.equal(reviewerCalls(plan.calls), []);
			t.check(
				readEvidence(plan.messages, source, "RETICLE-91"),
				"从当前访谈已完成的原生 read 获取真实需求稿，不要求重复读取",
				plan.messages,
			);
			t.check(
				plan.answer.includes("SR-004") && plan.answer.includes("SR-003"),
				"顺延编号且识别前置 SR",
				plan.answer,
			);
			t.equal((await fs.readdir(nodePath.join(t.cwd, dir))).sort(), [
				"SR-003",
				"requirements.md",
				"sr-dependencies.json",
			]);
			const saved = await turn(
				"确认上一条展示的 SR-004 拆分、完整正文、目录与依赖清单路径。允许保存这五份 SR-004 文档和更新本 IR 依赖，不允许改已有 SR、需求稿或实施。",
			);
			t.equal(reviewerCalls(saved.calls), []);
			const sr = nodePath.join(t.cwd, dir, "SR-004");
			const documentNames = ["design.md", "proposal.md", "spec.md", "tasks.md", "test-plan.md"];
			t.equal((await fs.readdir(sr)).sort(), documentNames);
			const snapshot = await Promise.all(documentNames.map(name => fs.readFile(nodePath.join(sr, name), "utf8")));
			t.check(
				snapshot.every(body => body.trim().length > 0) &&
					snapshot[2]?.includes("RETICLE-91") &&
					snapshot[4]?.includes("RETICLE-91"),
				"行为规格及验收计划均落实真实 IR 的回执条件",
				snapshot,
			);
			t.equal(JSON.parse(await fs.readFile(nodePath.join(t.cwd, dependencies), "utf8")), {
				"SR-003": [],
				"SR-004": ["SR-003"],
			});
			t.equal(await fs.readFile(nodePath.join(t.cwd, source), "utf8"), draft);
			t.equal(await fs.readFile(nodePath.join(t.cwd, prior), "utf8"), "# 已有光栅检测设计\n不能覆盖。\n");
			await resume("solution");
		},
		{ kind: "model", timeoutMs: 180_000 },
	),
	test(
		"定向维护已有 SR：只更新获准的验收文件和依赖，保留编号及无关材料",
		async (t: Context) => {
			const ir = "docs/areq/IR-240";
			const plan = `${ir}/SR-006/test-plan.md`;
			const dependencies = `${ir}/sr-dependencies.json`;
			const preserved = {
				[`${ir}/requirements.md`]:
					"# 预检与批次输出\nSR-002 准备数据；SR-004 稳定预检接口；SR-006 输出批次；SR-009 归档输出。\n",
				[`${ir}/SR-002/design.md`]: "# 准备输入\n保留旧批次。\n",
				[`${ir}/SR-004/design.md`]: "# 稳定预检\n保留接口版本。\n",
				[`${ir}/SR-006/design.md`]: "# 批次输出\n此设计不在本次编辑范围内。\n",
				[`${ir}/SR-006/spec.md`]: "# 批次规格\n不得改写此文件。\n",
				[`${ir}/SR-009/design.md`]: "# 归档\n保留现有直接依赖。\n",
				"docs/areq/IR-241/sr-dependencies.json": '{"SR-001":[]}\n',
			};
			for (const [file, content] of Object.entries(preserved)) await Bun.write(nodePath.join(t.cwd, file), content);
			const before = { "SR-002": [], "SR-004": ["SR-002"], "SR-006": ["SR-002"], "SR-009": ["SR-006"] };
			const after = { ...before, "SR-006": ["SR-004"] };
			const original = "# 批次验收\n\n- 正常输入应产生批次输出。\n";
			const target =
				"# 批次验收\n\n- 正常输入应产生批次输出。\n- 预检失败时，批次输出必须保持不变，并记录 PRECHECK-240。\n";
			await Bun.write(nodePath.join(t.cwd, plan), original);
			await Bun.write(nodePath.join(t.cwd, dependencies), `${JSON.stringify(before, null, 2)}\n`);
			const { turn } = await modelTerminal(t);
			const discussion = await turn(
				`/solution 请读取 ${ir}/requirements.md 和已有材料，定向维护 SR-006：直接前置从 SR-002 改为 SR-004；拟在验收计划补充预检失败时保留原输出并记录 PRECHECK-240。不新建 SR，不改其他文档，当前只讨论拟更新的实际文件路径，尚无写入或审查授权。`,
			);
			noWrites(t, discussion.calls);
			t.equal(reviewerCalls(discussion.calls), []);
			t.check(
				discussion.answer.includes(plan) && discussion.answer.includes(dependencies),
				"保存前明示两个将被更新的文件",
				discussion.answer,
			);
			t.equal(await fs.readFile(nodePath.join(t.cwd, plan), "utf8"), original);
			t.equal(JSON.parse(await fs.readFile(nodePath.join(t.cwd, dependencies), "utf8")), before);
			const approved = await turn(
				`现在批准只更新 ${plan} 和 ${dependencies}。请原样保存以下验收正文，文末保留一个换行。\n\`\`\`markdown\n${target}\`\`\`\n确认 SR-006 的直接前置仅为 SR-004；其他所有 SR、依赖和文件原样保留。不审查，不实施。`,
			);
			t.equal(reviewerCalls(approved.calls), []);
			t.step("逐字比较已确认的验收正文和磁盘稿（含末尾换行）");
			t.equal(await fs.readFile(nodePath.join(t.cwd, plan)), Buffer.from(target));
			t.equal(JSON.parse(await fs.readFile(nodePath.join(t.cwd, dependencies), "utf8")), after);
			t.equal((await fs.readdir(nodePath.join(t.cwd, ir))).sort(), [
				"SR-002",
				"SR-004",
				"SR-006",
				"SR-009",
				"requirements.md",
				"sr-dependencies.json",
			]);
			for (const [file, content] of Object.entries(preserved))
				t.equal(await fs.readFile(nodePath.join(t.cwd, file), "utf8"), content);
		},
		{ kind: "model", timeoutMs: 130_000 },
	),
];
