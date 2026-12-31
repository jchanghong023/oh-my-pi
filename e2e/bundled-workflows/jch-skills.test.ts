import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils/temp";
import { launchContextPair } from "../helpers/context-run";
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

export default [
	test(
		"jch-context 实测从安装版和源码版取得两个独立的免费模型会话",
		async (t: Context) => {
			const marker = crypto.randomUUID();
			const task = "用 read 读取 sample.txt，只回复该文件里的编号。";
			const pending = launchContextPair({ task, files: { "sample.txt": marker } }, t);
			t.defer(async () => {
				const pair = await pending.catch(() => undefined);
				if (pair) await removeWithRetries(pair.directory);
			});
			const pair = await pending;
			t.check(pair.baseline.id !== pair.candidate.id, "会话 ID 不同", pair);
			for (const side of [pair.baseline, pair.candidate]) {
				t.capture(side.id, JSON.stringify(side));
				t.check(side.exitCode === 0 && side.journal, "真实会话执行成功", side);
				const entries = await modelSessionEntries<{
					type: string;
					id?: string;
					model?: string;
					resolvedModelIsFallback?: boolean;
					message?: Parameters<typeof messageText>[0];
				}>(side.journal);
				t.equal(entries.find(entry => entry.type === "session")?.id, side.id);
				const routes = entries.filter(entry => entry.type === "model_change");
				t.check(
					routes.length && routes.every(route => route.model === freeModel && !route.resolvedModelIsFallback),
					"两侧均使用默认免费入口",
					routes,
				);
				const messages = entries.flatMap(entry => entry.message ?? []);
				t.check(messages.some(m => m.role === "user" && messageText(m).includes(task)), "任务一致", side);
				t.check(messages.some(m => m.toolName === "read" && messageText(m).includes(marker)), "实际读取样本", side);
				t.check(messageText(messages.findLast(m => m.role === "assistant")).includes(marker), "最终回复可核实", side);
			}
		},
		{ kind: "model", timeoutMs: 630_000 },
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
			const results = messages.filter(m => m.role === "toolResult").map(messageText);
			const answer = messageText(messages.findLast(m => m.role === "assistant"));
			t.capture("审查回复", answer);
			t.check(
				results.some(text => text.includes(sessionId) && text.includes("snapshotLine")),
				"读取本会话快照",
				results,
			);
			t.check(!results.some(text => text.includes("旧快照缺少项目规则位置")), "新会话按首轮记录定位规则", results);
			t.check(answer.includes("bash") && answer.includes("read"), "覆盖首轮工具定义", answer);
			t.check(!/工资单/.test([...results, answer].join("\n")), "不读取或报告用户正文", answer);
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
