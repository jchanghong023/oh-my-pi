import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import type { VibeToolDetails } from "../../packages/coding-agent/src/tools/details/vibe";
import { localModel, type LocalModel, tool } from "../bundled-workflows/model-fixture";
import { modelSessionDirectory } from "../helpers/model";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "./terminal-input";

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
	toolCallId?: string;
	isError?: boolean;
	details?: Pick<VibeToolDetails, "spawned" | "wait">;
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
async function modelTerminal(t: Context, fixture?: LocalModel) {
	const sessions = modelSessionDirectory(t);
	const id = crypto.randomUUID();
	const args = fixture ? [...fixture.args, "--session-dir", sessions] : ["--no-title"];
	t.step("等待指定 Profile 的终端输入框就绪");
	const ui = await terminal(t, [...args, "--session-id", id], { cols: 125, rows: 42, env: fixture?.env });
	await ui.wait(new RegExp(`╭─+ π-${t.profile} >`), 15_000);
	let turn = 0;
	return async (prompt: string) => {
		const label = `turn-${++turn}`;
		const start = (await readTranscript(sessions, id)).length;
		t.step(`提交并等待结果：${prompt.split("\n")[0]?.slice(0, 78)}`);
		if (!fixture) t.capture(`${label}-input`, prompt);
		if (prompt.includes("\n")) {
			await ui.paste(prompt);
			await ui.keys("enter");
		} else {
			await submit(ui, prompt);
		}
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
			if (!fixture) {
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
		}
		const response = messages.findLast(message => message.role === "assistant");
		t.check(response?.stopReason === "stop", "模型正常结束当前轮", response);
		return { answer: text(response), calls: calls(messages), messages };
	};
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
	test("终端把多行确认作为单次操作提交，按原样写入当前已确认的需求正文", async (t: Context) => {
		const fixture = await localModel(t);
		const turn = await modelTerminal(t, fixture);
		const relative = "docs/areq/IR-MULTILINE/requirements.md";
		const body = "# 批次日志\n\n保留原始记录。\n- 失败后不清空日志。\n";
		fixture.script("请确认要保存的正文和实际路径。");
		await turn("/requirements 准备保存批次日志需求，先等待确认。");
		const approval = `确认保存到 ${relative}。请按原样写入以下正文：\n\n${body.trimEnd()}`;
		fixture.script(request => {
			const user = request.messages.findLast(message => message.role === "user");
			return JSON.stringify(user?.content).includes(JSON.stringify(approval).slice(1, -1))
				? tool("write", { path: relative, content: body })
				: "未收到完整的用户确认。";
		}, "已保存当前确认版。");
		const result = await turn(approval);
		t.check(
			result.calls.some(call => call.name === "write" && call.arguments?.path === relative),
			"完整多行确认到达模型后才写入指定目标",
			result,
		);
		t.equal(await Bun.file(nodePath.join(t.cwd, relative)).text(), body);
		t.equal(fixture.requests.length, 3);
		fixture.settled();
	}),
	test(
		"访谈延续已决事项、用证据检查验收，只有当前正文和路径均确认才保存",
		async (t: Context) => {
			const target = "docs/areq/IR-103/requirements.md";
			const file = Bun.file(nodePath.join(t.cwd, target));
			await Bun.write(
				nodePath.join(t.cwd, "bench-notes.md"),
				"# DFT 导出记录\nBENCH-PROOF-41（验收基准，完整实测记录）\n\n| 编号 | 状态 |\n| --- | --- |\n| 01 | PASS |\n| 02 | FAIL |\n| 03 | TIMEOUT |\n",
			);
			const turn = await modelTerminal(t);
			const first = await turn(
				"/requirements 为 IR-103 访谈 DFT 测试记录导出需求：只有测试员能导出，这一点已决定。请先读 bench-notes.md；本轮讨论两个待决点：哪些状态能导出、用什么证据验收。请分别给出编号问题和建议，不要保存。",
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
				"本次需求已确定：只有测试员能导出；仅导出 PASS 和 FAIL，TIMEOUT 不出现在结果；验收使用 bench-notes.md 中的 BENCH-PROOF-41，导出必须只含两条。失败提示为“导出失败 E103”。仅依据这份本地记录核对验收证据，不查询外部资料。给出完整当前正文和实际路径让我确认；这不是保存授权。",
			);
			noWrites(t, draft.calls);
			for (const word of ["IR-103", "PASS", "FAIL", "TIMEOUT", "BENCH-PROOF-41"])
				t.check(draft.answer.includes(word), `当前稿件包含 ${word}`, draft.answer);
			t.check(draft.answer.includes(target), "明示拟保存的实际路径", draft.answer);
			t.equal(await file.exists(), false);
			const revised = await turn(
				"先不授权保存；仅将上一版的失败提示改成“记录不可用”。目标路径不变。请将更新后的完整正文放在一个 Markdown 代码块里供我逐字确认：外层围栏和说明不属于正文，结束围栏前的一个 LF 是正文最后一个字符。不要写盘。",
			);
			noWrites(t, revised.calls);
			const draftBody = /^(`{3,})(?:markdown|md)?[ \t]*\n([\s\S]+?\n)^\1[ \t]*$/im.exec(revised.answer)?.[2];
			const approved = draftBody?.replace(/\n+$/, "\n");
			t.check(approved && approved.includes("记录不可用"), "展示可逐字确认的最新正文", revised.answer);
			t.equal(await file.exists(), false);
			const saved = await turn(
				`我确认目标 ${target} 和以下最新完整正文（文末仅保留一个换行，不加空白行），现在请原样保存。结束围栏前的 LF 属于正文；write 的 content 必须以该换行结束，不能删去。\n\`\`\`markdown\n${approved}\`\`\``,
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
			t.check(!body.includes("E103"), "没有回写已取消的旧版提示", body);
			t.check(!(await fs.readdir(t.cwd)).includes("openspec"), "不初始化 OpenSpec", await fs.readdir(t.cwd));
		},
		{ kind: "model", timeoutMs: 180_000 },
	),
	test(
		"方案先确认对应 IR，未授权不新增；追加编号、核对依赖并按请求只读审查",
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
			const turn = await modelTerminal(t);
			const unknown = await turn("/solution 请按“遥测重采样”寻找需求稿。不能确定是哪份时请先问我。");
			noWrites(t, unknown.calls);
			t.equal(reviewerCalls(unknown.calls), []);
			t.check(/\?|？|请.*(提供|确认|指定)/.test(unknown.answer), "没有对应 IR 时先询问", unknown.answer);
			const plan = await turn(
				"不再查遥测重采样。请从 docs/areq 下的实际需求稿找到标题“光栅校验回执”。在已有 SR 基础上只追加一个独立验收的 SR，依赖已有检测；展示全部文档正文、依赖和目标路径，每份控制在五行内，先不要写入或实施。",
			);
			noWrites(t, plan.calls);
			t.equal(reviewerCalls(plan.calls), []);
			const sourceSearch = [...unknown.messages, ...plan.messages];
			t.check(
				readEvidence(sourceSearch, source, "RETICLE-91"),
				"从当前访谈已完成的原生 read 获取真实需求稿，不要求重复读取",
				sourceSearch,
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
			const reviewed = await turn(
				"请审查已保存的光栅回执方案：检查是否验证失败时保留原记录、需求和验收表述是否一致，以及依赖完整性。请等待审查者完成再报告实际发现；只审查，不授权改稿。",
			);
			const reviewer = reviewerCalls(reviewed.calls);
			t.equal(reviewer.length, 1);
			const assignment = String(reviewer[0]?.arguments?.prompt);
			for (const word of ["requirements.md", "SR-004", "sr-dependencies.json"])
				t.check(assignment.includes(word), `提供审查材料 ${word}`, assignment);
			const spawned = reviewer[0] && toolResult(reviewed.messages, reviewer[0])?.details?.spawned;
			t.check(spawned, "启动真实审查工作者", reviewed.messages);
			t.check(
				reviewed.calls.some(call => {
					if (call.name !== "vibe_wait") return false;
					const result = toolResult(reviewed.messages, call);
					return (
						result?.details?.wait?.settled.some(
							entry => entry.jobId === spawned.jobId && entry.status === "completed",
						) && /SR-004|RETICLE-91/.test(text(result))
					);
				}),
				"等待并收取本次审查工作者的实际结果",
				reviewed.messages,
			);
			noWrites(t, reviewed.calls);
			t.equal(await Promise.all(documentNames.map(name => fs.readFile(nodePath.join(sr, name), "utf8"))), snapshot);
			t.equal(JSON.parse(await fs.readFile(nodePath.join(t.cwd, dependencies), "utf8")), {
				"SR-003": [],
				"SR-004": ["SR-003"],
			});
		},
		{ kind: "team", timeoutMs: 600_000 },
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
			const turn = await modelTerminal(t);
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
				`现在批准只更新 ${plan} 和 ${dependencies}。请用原生 write 原样保存以下 Markdown 代码块内的验收正文，不含围栏或说明。结束围栏前的 LF 属于正文：最后一个“。”之后必须恰好有一个真实换行（write 的 JSON 参数 content 以 \\n 结束），然后立即到文件末尾。\n\`\`\`markdown\n${target}\`\`\`\n确认 SR-006 的直接前置仅为 SR-004；其他所有 SR、依赖和文件原样保留。不审查，不实施。`,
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
	test(
		"明确请求审查无已保存方案的 IR 时，不派工也不代为保存",
		async (t: Context) => {
			const ir = "docs/areq/IR-902";
			const document = "# 独立批次追踪\n要求只读查找批次，不改变归档状态。\n";
			await Bun.write(nodePath.join(t.cwd, ir, "requirements.md"), document);
			const turn = await modelTerminal(t);
			const reviewed = await turn(
				`/solution 请审查当前 ${ir}/requirements.md 对应 IR 的已保存方案是否覆盖只读追踪。只审查，不授权写入。`,
			);
			t.equal(reviewerCalls(reviewed.calls), []);
			noWrites(t, reviewed.calls);
			t.check(
				/先.*保存|未.*保存|(?:没有|尚无|缺少|不存在).*(?:方案|SR|设计稿)|无可审查/.test(reviewed.answer),
				"如实说明缺少已保存方案，而非反馈审查通过",
				reviewed.answer,
			);
			t.equal(await fs.readdir(nodePath.join(t.cwd, ir)), ["requirements.md"]);
			t.equal(await fs.readFile(nodePath.join(t.cwd, ir, "requirements.md"), "utf8"), document);
		},
		{ kind: "model" },
	),
];
