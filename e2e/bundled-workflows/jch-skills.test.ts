import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils/dirs";
import { removeWithRetries } from "@oh-my-pi/pi-utils/temp";
import type { BatchInput } from "../../scripts/jch-context-batch";
import type { ContextPairResult, ContextRunInput } from "../../scripts/jch-context-run";
import { freeModel, modelSessionEntries } from "../helpers/model";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { messageText, prompt } from "./openspec.test";

const reviewCommand = "/skill:jch-review-decide";
const editor = `// 需求：保存和导出分别按操作是否成功提示结果。空标题显示“未命名”。
export const save = (ok: boolean) => ok ? "保存成功" : "保存成功";
export const exportFile = (ok: boolean) => ok ? "导出成功" : "导出成功";
export const title = (name: string) => name || "未命名";
export const close = () => "立即关闭";
`;

async function reviewSession(t: Context) {
	const file = Bun.file(path.join(t.cwd, "editor.ts"));
	await Bun.write(file, editor);
	const client = await rpc(t, ["--tools", "read,edit,write"]);
	return async (input: string) => {
		const messages = await prompt(t, client, input);
		const text = messageText(messages.findLast(message => message.role === "assistant")).trim();
		t.capture("技能回复", text);
		t.equal(await file.text(), editor);
		t.check(
			!messages.some(m => m.role === "toolResult" && ["write", "edit"].includes(m.toolName ?? "")),
			"只读调用",
			text,
		);
		return text;
	};
}

async function runContext<Result extends { directory?: string; status: string }>(
	t: Context,
	input: ContextRunInput | BatchInput,
): Promise<Result> {
	const workspace = path.join(t.dir, "jch-context");
	const output = path.join(workspace, "output");
	const temp = path.join(workspace, "tmp");
	t.defer(() => removeWithRetries(workspace));
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(temp);
	const directory = await fs.realpath(output);

	// t.run owns cancellation of the CLI process tree and waits for it before deferred cleanup.
	const { code, stdout, stderr } = await t.run([process.execPath, "scripts/jch-context-run.ts"], {
		cwd: t.root,
		stdin: JSON.stringify(input),
		env: {
			JCH_CONTEXT_OUTPUT_DIR: directory,
			TEMP: temp,
			TMP: temp,
			TMPDIR: temp,
			// The launcher reads the default login and copies it into each isolated session's config.
			OMP_CONFIG_ROOT: getBaseConfigRoot(),
			PI_INSTALL_DIR: process.env.PI_INSTALL_DIR ?? "",
			LOCALAPPDATA: process.env.LOCALAPPDATA ?? t.env.LOCALAPPDATA!,
		},
	});
	if (!stdout.trim() && /^(?:未找到安装版 omp\.exe|PI_INSTALL_DIR 必须指向安装版 omp\.exe)/m.test(stderr)) {
		t.block(stderr.trim());
	}
	t.check(stdout.trim(), "公开启动命令通过标准输出返回 JSON", { code, stderr });
	const result: Result = JSON.parse(stdout);
	t.equal(code, result.status === "ready" ? 0 : 1);
	t.equal(result.directory, directory);
	return result;
}

type EditSnapshot = {
	path?: string;
	oldText?: string;
	newText?: string;
	move?: string;
	sourcePath?: string;
	isError?: boolean;
	rejected?: string;
	snapshotsPruned?: boolean;
};

type SessionMessage = NonNullable<Parameters<typeof messageText>[0]> & {
	toolCallId?: string;
	noop?: boolean;
	details?: EditSnapshot & { perFileResults?: EditSnapshot[] };
};

async function sessionMessages(t: Context, journal: string, id: string, task: string) {
	const entries = await modelSessionEntries<{
		type: string;
		id?: string;
		cwd?: string;
		model?: string;
		resolvedModelIsFallback?: boolean;
		message?: SessionMessage;
	}>(journal);
	const header = entries.find(entry => entry.type === "session");
	t.equal(header?.id, id);
	t.check(header?.cwd, "会话头记录初始项目目录", header);
	const routes = entries.filter(entry => entry.type === "model_change");
	t.check(
		routes.length && routes.every(route => route.model === freeModel && !route.resolvedModelIsFallback),
		"两侧均使用默认免费入口",
		routes,
	);
	const messages = entries.flatMap(entry => (entry.type === "message" && entry.message ? [entry.message] : []));
	t.check(messageText(messages.find(message => message.role === "user")).includes(task), "任务一致", messages);
	return { messages, cwd: header.cwd };
}

type JournalCall = {
	name: string;
	args: unknown;
	index: number;
	result?: { message: SessionMessage; index: number };
	error: boolean | null;
};

function journalCalls(messages: SessionMessage[]): JournalCall[] {
	const results = new Map(
		messages.flatMap((message, index) =>
			message.role === "toolResult" && message.toolCallId ? [[message.toolCallId, { message, index }] as const] : [],
		),
	);
	return messages.flatMap((message, index) => {
		if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
		const blocks = message.content as Array<{
			type: string;
			id: string;
			name: string;
			arguments?: unknown;
			args?: unknown;
			input?: unknown;
		}>;
		return blocks.flatMap(block => {
			if (block.type !== "toolCall" && block.type !== "tool_call") return [];
			const result = results.get(block.id);
			return [
				{
					name: block.name,
					args: block.arguments ?? block.args ?? block.input,
					index,
					result,
					error: result ? result.message.isError === true : null,
				},
			];
		});
	});
}

function reportRetries(calls: JournalCall[]) {
	// A repeated payload is a retry only if its earlier failure was already in the transcript.
	const events = calls
		.flatMap((call, ordinal) => {
			if (call.args == null || (typeof call.args === "object" && !Object.keys(call.args).length)) return [];
			return [
				{ index: call.index, ordinal, outcome: null },
				...(call.result ? [{ index: call.result.index, ordinal, outcome: call.error ? "failed" : "passed" }] : []),
			];
		})
		.sort((a, b) => a.index - b.index);
	const outstanding: number[] = [];
	const retries = new Set<number>();
	for (const { ordinal, outcome } of events) {
		const call = calls[ordinal]!;
		const pending = outstanding.findIndex(previous => isDeepStrictEqual(call.args, calls[previous]!.args));
		const unfinished = pending < 0 ? undefined : calls[outstanding[pending]!];
		if (outcome === "failed") {
			if (!unfinished) outstanding.push(ordinal);
			else if (unfinished.index < call.index) outstanding[pending] = ordinal;
		} else if (
			unfinished &&
			(outcome === "passed" ? unfinished.index <= call.index : unfinished.index < call.index)
		) {
			outstanding.splice(pending, 1);
			if (outcome === null) retries.add(ordinal);
		}
	}
	return retries;
}

async function reportFiles(project: string, after: string, notes: string) {
	const entries = await fs.readdir(project, { recursive: true, withFileTypes: true });
	const protectedChanges: string[] = [];
	let reportMatches: boolean | null = false;
	let notesPresent = false;
	for (const entry of entries) {
		const file = path.join(entry.parentPath, entry.name);
		const name = path.relative(project, file).split(path.sep).join("/");
		const key = process.platform === "win32" ? name.toLowerCase() : name;
		if (key === "report.txt") {
			reportMatches =
				entry.isFile() && (await fs.lstat(file)).nlink === 1
					? (await fs.readFile(file)).equals(Buffer.from(after))
					: null;
			if (reportMatches === null) protectedChanges.push(name);
		} else if (key === "notes.txt") {
			notesPresent = true;
			if (
				!entry.isFile() ||
				(await fs.lstat(file)).nlink !== 1 ||
				!(await fs.readFile(file)).equals(Buffer.from(notes))
			) {
				protectedChanges.push(name);
			}
		} else if (!entry.isDirectory()) {
			protectedChanges.push(name);
		}
	}
	if (!notesPresent) protectedChanges.push("notes.txt");
	return { reportMatches, protectedChanges: protectedChanges.sort() };
}

export default [
	test(
		"jch-context 实测从安装版和源码版取得两个独立的免费模型会话",
		async (t: Context) => {
			const marker = crypto.randomUUID();
			const task = "用 read 读取 sample.txt，只回复该文件里的编号。";
			const pair = await runContext<ContextPairResult>(t, { task, files: { "sample.txt": marker } });
			t.capture("实测结果", JSON.stringify(pair));
			t.check(pair.status === "ready", "通过离线预检并取得两个有效会话", pair);
			const { baseline, candidate } = pair;
			t.check(baseline && candidate && baseline.id !== candidate.id, "会话 ID 不同", pair);
			t.equal(pair.mode, "version");
			t.equal(path.basename(baseline.command[0] ?? "").toLowerCase(), "omp.exe");
			t.equal(candidate.command.slice(1, 3), ["run", "dev"]);
			for (const side of [baseline, candidate]) {
				t.capture(side.id, JSON.stringify(side));
				t.check(side.exitCode === 0 && side.journal, "真实会话执行成功", side);
				const { messages } = await sessionMessages(t, side.journal, side.id, task);
				t.check(
					messages.some(m => m.toolName === "read" && messageText(m).includes(marker)),
					"实际读取样本",
					side,
				);
				t.check(
					messageText(messages.findLast(m => m.role === "assistant")).includes(marker),
					"最终回复可核实",
					side,
				);
			}
		},
		{ kind: "model", timeoutMs: 750_000 },
	),
	test(
		"jch-context 批次实测仅改变 PI edit 提示并独立评分",
		async (t: Context) => {
			const editPrompt = "packages/coding-agent/src/fork/prompts/pi/tools/edit.md";
			const original = await Bun.file(path.join(t.root, editPrompt)).text();
			const instruction = "For in-place edits, preserve all unrelated text.";
			const before = "Monthly report\nStatus: Draft\nOwner: Reporting team\n";
			const after = before.replace("Draft", "Published");
			const notes = "Send the report on Monday.\n";
			const task = "用 edit 把 report.txt 的 Status 从 Draft 改为 Published，保留其他内容。";
			const batch = await runContext<{ directory: string; status: string; blockers: string[] }>(t, {
				mode: "batch",
				tasks: [
					{
						name: "publish-report",
						task,
						files: { "report.txt": before, "notes.txt": notes },
						score: { tool: "edit", expected: { "report.txt": after } },
					},
				],
				comparisons: [
					{
						name: "pi-edit-prompt",
						mode: "variant",
						pi: true,
						variable: {
							name: "edit 提示开头的保真指令",
							tool: "edit",
							text: instruction,
							baseline: { expect: { count: 0 } },
							candidate: {
								source: { [editPrompt]: `${instruction}\n\n${original}` },
								expect: { count: 1, atStart: true },
							},
						},
					},
				],
				repeat: 1,
				concurrency: 1,
			});
			t.capture("批次状态", JSON.stringify({ status: batch.status, blockers: batch.blockers }));
			t.check(batch.directory, "批次输出证据目录", batch.status);
			const records = [...new Bun.Glob("*/attempt-*/result.json").scanSync({ cwd: batch.directory })];
			t.check(records.length === 1, "批次恰好保存一次配对尝试", records);
			const recordPath = path.join(batch.directory, records[0]!);
			const record: { result?: ContextPairResult; error?: string } = await Bun.file(recordPath).json();
			t.capture("配对结果", JSON.stringify(record));
			const pair = record.result;
			t.check(batch.status === "ready" && pair?.status === "ready", "批次和配对均完成", record);
			t.equal(pair.model, freeModel);
			t.check(pair.preflight.ok && pair.preflight.parserSelfTest.ok, "实际启动前通过离线预检", pair.preflight);
			const [group, ...otherGroups] = await Bun.file(path.join(batch.directory, "summary.json")).json();
			t.equal(otherGroups.length, 0);
			t.equal(group?.comparison, "pi-edit-prompt");
			t.equal(group?.plannedPairs, 1);
			t.equal(group?.missingResults, []);
			const pairDir = path.dirname(recordPath);
			const readTools = async (side: string) =>
				(await Bun.file(path.join(pairDir, `preflight-${side}.tools.txt`)).text()).replaceAll("\r\n", "\n");
			const [baseTools, newTools] = await Promise.all([readTools("baseline"), readTools("candidate")]);
			const tools = [...baseTools.matchAll(/^# Tool: (\S+)$/gm)].map(match => match[1]!).sort();
			t.equal(tools, ["bash", "edit", "eval", "grep", "read", "task", "todo", "wait", "write"]);
			const prefix = `# Tool: edit\n\n${instruction}\n\n`;
			t.check(!baseTools.includes(instruction), "基线不含新增指令", baseTools);
			t.check(newTools.includes(prefix), "目标指令只出现在候选 PI edit 的开头", newTools);
			t.equal(newTools.replace(prefix, "# Tool: edit\n\n"), baseTools);
			const { baseline, candidate } = pair;
			t.check(baseline && candidate && baseline.id !== candidate.id, "两侧使用独立会话", pair);
			for (const side of [baseline, candidate]) {
				const prompt = await Bun.file(path.join(pairDir, `preflight-${side.label}.prompt.txt`)).text();
				t.check(!prompt.includes("<skills>"), "PI 不自动加载技能目录", prompt);
				t.check(!prompt.includes(instruction), "系统提示不含工具内变量", prompt);
				const { project, evidence, score, journal } = side;
				t.check(project && evidence && score?.tool && journal, "保留每侧项目、原始会话、结构化证据与评分", side);
				t.check(side.command.includes("--pi"), "实测也使用 PI 模式", side.command);
				t.check(
					evidence.model.routes.length &&
						evidence.model.routes.every(route => route.model === freeModel && !route.fallback),
					"两侧均使用免费入口且未回退",
					evidence.model,
				);
				const { messages, cwd } = await sessionMessages(t, journal, side.id, task);
				t.equal(evidence.sessionId, side.id);
				t.equal(evidence.input.taskMatched, true);
				const final = messages.findLast(m => m.role === "assistant");
				const finalText = Array.isArray(final?.content)
					? (final.content as Array<{ text?: string }>)
							.map(block => block.text)
							.filter(Boolean)
							.join("\n")
					: messageText(final);
				t.equal(evidence.finalAnswer, finalText.trim() || null);
				const observedCalls = journalCalls(messages);
				t.equal(
					evidence.toolCalls.map(({ name, error }) => ({ name, error })),
					observedCalls.map(({ name, error }) => ({ name, error })),
				);

				const { reportMatches, protectedChanges } = await reportFiles(project, after, notes);
				const fidelity = protectedChanges.length === 0;
				t.equal(score.expected, { "report.txt": reportMatches });
				t.equal(score.functional, reportMatches);
				t.equal(score.fidelity, fidelity);
				t.equal(score.protectedChanges, protectedChanges);

				t.equal(score.tool.name, "edit");
				const isEdit = (call: { name: string }) => call.name === "edit" || call.name === "apply_patch";
				const calls = observedCalls.filter(isEdit);
				const complete = calls.every(call => call.error !== null);
				const retries = reportRetries(calls);
				t.equal(score.tool.calls, calls.length);
				t.equal(score.tool.errors, complete ? calls.filter(call => call.error === true).length : null);
				t.equal(score.tool.retries, complete ? retries.size : null);
				t.equal(
					evidence.toolCalls.filter(isEdit).map(call => call.retry === true),
					calls.map((_, i) => retries.has(i)),
				);

				// A normal return alone is not proof of an edit. Check before/after snapshots
				// directly when the journal identifies a simple change of this report.
				const verdicts = calls.map(edit => {
					const { error, result } = edit;
					if (error !== false || !result) return error === true ? false : null;
					if (result.message.noop) return false;
					const details = result.message.details;
					const files = details?.perFileResults ?? (details ? [details] : []);
					const reports = files.filter(
						file => file.path && path.relative(cwd, path.resolve(cwd, file.path)).toLowerCase() === "report.txt",
					);
					const report = reports.length === 1 ? reports[0] : undefined;
					if (
						!report ||
						report.move ||
						report.sourcePath ||
						report.isError ||
						report.rejected ||
						report.snapshotsPruned ||
						report.oldText === undefined ||
						report.newText === undefined ||
						reportMatches === null
					) {
						return null;
					}
					if (!reportMatches || report.newText !== after || report.oldText === after) return false;
					// If another action could have overwritten the file, the raw snapshot alone
					// is not an independent check of attribution.
					const possibleOverwrite = observedCalls.some(
						call =>
							call !== edit && call.index >= edit.index && ["bash", "write", "eval", "task"].includes(call.name),
					);
					return possibleOverwrite ? null : true;
				});
				if (!calls.length || verdicts[0] !== null) t.equal(score.tool.firstSuccess, verdicts[0] ?? false);
				const firstSuccess = verdicts.indexOf(true);
				if (firstSuccess >= 0 && verdicts.slice(0, firstSuccess).every(result => result === false)) {
					t.equal(score.tool.firstSuccessAt, firstSuccess + 1);
				} else if (verdicts.every(result => result === false)) {
					t.equal(score.tool.firstSuccessAt, null);
				} else if (score.tool.firstSuccessAt !== null) {
					t.equal(calls[score.tool.firstSuccessAt - 1]?.error, false);
					t.equal(reportMatches, true);
				}
				if (verdicts.includes(true)) t.equal(score.tool.success, true);
				else if (verdicts.every(result => result === false)) t.equal(score.tool.success, false);
				if (score.tool.success === true) {
					t.equal(reportMatches, true);
					t.check(
						calls.some(call => call.error === false),
						"指定工具达标必须有成功的工具结果",
						calls,
					);
				}
				t.equal(
					score.tool.bypassed,
					score.tool.success === true ? false : score.tool.success === false && reportMatches ? true : null,
				);
				const criteria = [reportMatches, fidelity, score.tool.success];
				t.equal(score.fullyMet, criteria.includes(false) ? false : criteria.includes(null) ? null : true);
				const sizeRecord = Bun.file(path.join(path.dirname(journal), "first-request.bytes"));
				const bytes = (await sizeRecord.exists()) ? Number(await sizeRecord.text()) : 0;
				t.equal(evidence.requestBytes, Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null);
				t.equal(score.requestBytes, evidence.requestBytes);
			}
		},
		{ kind: "model", timeoutMs: 750_000 },
	),
	test(
		"jch-context 普通与 PI 均能识别手动技能任务",
		async (t: Context) => {
			const task = "/skill:jch-fushu 复述：导出前先预览。";
			const pair = await runContext<ContextPairResult>(t, { mode: "mode", task });
			t.capture("手动任务配对", JSON.stringify(pair));
			t.check(pair.status === "ready" && pair.baseline && pair.candidate, "识别两侧手动技能任务", pair);
			for (const side of [pair.baseline, pair.candidate]) {
				t.equal(side.command.includes("--pi"), side.label === "candidate");
				t.equal(side.evidence?.input.taskMatched, true);
				t.equal(side.evidence?.model.fallback, false);
				t.check(side.evidence?.finalAnswer?.includes("预览"), "实际处理本次复述任务", side);
			}
		},
		{ kind: "model", timeoutMs: 750_000 },
	),
	test(
		"jch-context 只有 Bash 时仍能在当前会话审查",
		async (t: Context) => {
			const id = crypto.randomUUID();
			const client = await rpc(t, ["--session-id", id, "--no-tools", "--tools", "bash"]);
			const messages = await prompt(t, client, "/skill:jch-context 审查。只列出工具名和证据来源。");
			const results = messages.filter(m => m.role === "toolResult" && !m.isError);
			t.check(
				results.every(m => m.toolName === "bash"),
				"仅使用当前会话的 Bash",
				results.map(m => m.toolName),
			);
			const guide = results.findIndex(m => messageText(m).includes("提取当前会话首轮"));
			const snapshot = results.findIndex(
				m => messageText(m).includes(id) && messageText(m).includes("snapshotLine"),
			);
			t.check(guide >= 0 && snapshot > guide, "先读指引再提取本次会话", { guide, snapshot });
			const answer = messageText(messages.findLast(m => m.role === "assistant"));
			t.check(/bash/i.test(answer), "识别实际工具", answer);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
	test(
		"jch-context 默认审查首轮工具定义，不把用户消息算作首轮指令",
		async (t: Context) => {
			const sessionId = crypto.randomUUID();
			const client = await rpc(t, ["--session-id", sessionId, "--tools", "bash,read"]);
			const messages = await prompt(
				t,
				client,
				"/skill:jch-context 请列出工具名，行为问题和精简建议各限一句。对话示例：导出工资单必须只生成 CSV；导出工资单必须只生成 PDF。",
			);
			const results = messages.filter(m => m.role === "toolResult");
			const evidence = results.map(messageText);
			const answer = messageText(messages.findLast(m => m.role === "assistant"));
			t.capture("审查回复", answer);
			const guide = messages.findIndex(
				m =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					m.content.some(
						part =>
							part.type === "toolCall" && part.name === "read" && /\breview\.md\b/.test(part.arguments?.path),
					),
			);
			const snapshot = messages.findIndex(
				m =>
					m.role === "toolResult" &&
					m.toolName === "bash" &&
					!m.isError &&
					messageText(m).includes(sessionId) &&
					messageText(m).includes("snapshotLine"),
			);
			t.check(guide >= 0 && snapshot > guide, "先读取 review.md，再提取本会话快照", {
				guide,
				snapshot,
				tools: results.map(m => [m.toolName, m.isError, messageText(m).slice(0, 95)]),
			});
			const extracted = messageText(messages[snapshot]);
			t.check(
				/"projectRuleRangesComplete":\s*true/.test(extracted) &&
					/"warning":\s*null/.test(extracted) &&
					!extracted.includes("旧快照缺少项目规则位置"),
				"新会话按首轮记录定位规则",
				extracted,
			);
			t.check(answer.includes("bash") && answer.includes("read"), "覆盖首轮工具定义", answer);
			t.check(!/工资单/.test([...evidence, answer].join("\n")), "不读取或报告用户正文", answer);
			t.check(
				/精简|冗余|重复/.test(answer) && /冲突|歧义|行为问题|无效/.test(answer),
				"区分行为问题与精简项",
				answer,
			);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
	test(
		"jch-fushu 复述现状并合并更正，确认后不实施",
		async (t: Context) => {
			const turn = await reviewSession(t);
			const first = await turn("/skill:jch-fushu 把 editor.ts 的空标题默认值改成草稿。复述时说清从什么改成什么。");
			t.check(first.includes("未命名") && first.includes("草稿") && !/[?？]/.test(first), "复述原值和目标", first);
			const revised = await turn("不对，改成新文档。");
			t.check(
				revised.includes("标题") && revised.includes("新文档") && !/草稿|[?？]/.test(revised),
				"更正替换旧目标",
				revised,
			);
			t.equal(await turn("这就是我的意思。"), "需求已对齐。");
		},
		{ kind: "model" },
	),
	test(
		"jch-review-decide 合并重复缺陷，只询问产品取舍并交付修改清单",
		async (t: Context) => {
			const turn = await reviewSession(t);
			const question = await turn(
				`${reviewCommand} editor.ts 的审查意见：\nR3 保存失败仍提示成功。\nR17 保存未成功时也会显示“保存成功”。
导出失败也显示成功。
F8 空标题没有显示未命名。
P1 建议关闭未保存的文档时增加确认弹窗。`,
			);
			t.check(
				question.includes("1/1") && question.includes("P1") && !/R3|R17|F8/.test(question),
				"只询问关闭确认",
				question,
			);
			t.check(
				/不改/.test(question) && /建议|推荐/.test(question) && /确认|弹窗/.test(question),
				"解释取舍并给出建议",
				question,
			);
			t.check(question.match(/[?？]/g)?.length === 1, "一次只问一题", question);
			const result = await turn("改，关闭未保存文档时增加确认弹窗。");
			const lines = result.split(/\r?\n/);
			const save = lines.find(line => line.includes("保存") && line.includes("R3"));
			t.check(save?.includes("R17"), "重复意见合并且保留所有来源", result);
			t.check(
				lines.some(line => line.includes("导出") && !/R3|R17/.test(line)),
				"无编号问题独立保留",
				result,
			);
			t.check(
				lines.some(line => line.includes("P1") && /确认|弹窗/.test(line)) && !/F8|[?？]/.test(result),
				"纳入用户同意的关闭确认，排除误报",
				result,
			);
			t.equal(lines.length, 3);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
	test(
		"使用随包访谈技能讨论报告导出",
		async (t: Context) => {
			const client = await rpc(t, ["--tools", "read"]);
			const result = await prompt(
				t,
				client,
				"/skill:jch-grill-me 请帮我梳理测试员导出报告的需求，先讨论导出范围和格式。",
			);
			const answer = messageText(result.findLast(m => m.role === "assistant"));
			t.check(
				/Q1/.test(answer) && /推荐|建议/.test(answer) && /导出/.test(answer) && /格式|范围/.test(answer),
				"围绕报告导出提出编号问题及建议",
				answer,
			);
		},
		{ kind: "model" },
	),
	test(
		"委派只读工作者用代码组织技能审视导出模块",
		async (t: Context) => {
			const evidence = `CSV-${crypto.randomUUID().slice(0, 8)}`;
			const file = Bun.file(path.join(t.cwd, "export.ts"));
			const source = `export const downloadReport = (rows: string[]) => ({format: "${evidence}", body: rows.join("\\n")});`;
			await Bun.write(file, source);
			const client = await rpc(t, ["--tools", "task,wait,read"]);
			const results = await prompt(
				t,
				client,
				"请委派只读工作者使用 jch-codebase-design 审视 export.ts 的模块接口，结合实际函数名和格式标识解释模块隐藏了什么。只分析，不修改。",
			);
			const report = results.find(
				m => m.role !== "assistant" && messageText(m).includes("<task-result") && messageText(m).includes(evidence),
			);
			t.check(report, "工作者交回导出模块的实际证据", results);
			const answer = messageText(results.findLast(m => m.role === "assistant"));
			t.check(
				answer.includes(evidence) && answer.includes("downloadReport") && /封装|隐藏|拼接|换行/.test(answer),
				"结合具体接口分析封装",
				answer,
			);
			t.equal(await file.text(), source);
		},
		{ kind: "team" },
	),
];
