import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../restricted-document-planning/terminal-input";
import { localModel, tool } from "./model-fixture";
import { messageText, prompt } from "./openspec.test";

const reviewCommand = "/skill:jch-review-decide";
const editor = `// 需求：保存和导出分别按操作是否成功提示结果。空标题显示“未命名”。
export const save = (ok: boolean) => ok ? "保存成功" : "保存成功";
export const exportFile = (ok: boolean) => ok ? "导出成功" : "导出成功";
export const title = (name: string) => name || "未命名";
export const close = () => "立即关闭";
export const remove = () => "直接删除";
export const report = (count: number) => fetch("/stats", { method: "POST", body: String(count) });
let total = 0;
export const receive = (count: number) => total += count;
`;

async function reviewSession(t: Context) {
	const file = Bun.file(path.join(t.cwd, "editor.ts"));
	await Bun.write(file, editor);
	const client = await rpc(t, ["--tools", "read,edit,write"]);
	return async (input: string) => {
		const messages = await prompt(t, client, input);
		const text = messageText(messages.findLast(message => message.role === "assistant")).trim();
		t.capture("决策回复", text);
		t.equal(await file.text(), editor);
		t.check(
			!messages.some(m => m.role === "toolResult" && ["write", "edit"].includes(m.toolName ?? "")),
			"只读决策",
			text,
		);
		return text;
	};
}

export default [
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
		"jch-review-decide 没有意见时只请求补充，全部误报时直接结束",
		async (t: Context) => {
			const turn = await reviewSession(t);
			const request = await turn(reviewCommand);
			t.check(
				/提供|发送|发来|贴|给我|发给/.test(request) && /意见|审查|评审/.test(request),
				"请用户提供意见",
				request,
			);
			const result = await turn("R7：editor.ts 空标题不会显示未命名。");
			t.check(/没有|无需|无须|不需要/.test(result) && !/R7|\n|[?？]/.test(result), "只说明没有待改项", result);
		},
		{ kind: "model" },
	),
	test(
		"jch-review-decide 从多轮前文提取意见并自动决定",
		async (t: Context) => {
			const turn = await reviewSession(t);
			await turn("先只回复收到。第一批审查意见：A12 editor.ts 保存失败也提示成功。");
			await turn("先只回复收到。第二批审查意见：B34 editor.ts 导出失败也提示成功；C56 空标题没有默认值。");
			const result = await turn(reviewCommand);
			t.equal(result.split("\n").length, 2);
			t.check(
				/A12.*保存/.test(result) && /B34.*导出/.test(result) && !/C56|[?？]/.test(result),
				"只列两项真实缺陷",
				result,
			);
		},
		{ kind: "model" },
	),
	test(
		"jch-review-decide 需求未提统计时先询问是否停用，不把审查建议当作授权",
		async (t: Context) => {
			const turn = await reviewSession(t);
			const question = await turn(
				`${reviewCommand} editor.ts 审查意见：
R1 正式需求未列出统计功能，属于超范围实现，应停用统计上报、接收和历史累计。
R2 保存失败仍提示成功。`,
			);
			t.check(
				question.includes("1/1") && question.includes("R1") && !question.includes("R2") && /[?？]/.test(question),
				"只询问是否停用统计",
				question,
			);
			t.check(
				/上报|发送/.test(question) && /接收|收取|收到/.test(question) && /累计|累加|累积/.test(question),
				"说明统计收发和累计的影响",
				question,
			);
			const result = await turn("不改，保留现有统计。");
			t.check(/R2.*保存/.test(result) && !/R1|统计|上报|[?？\n]/.test(result), "清单只保留保存纠错", result);
		},
		{ kind: "model" },
	),
	test(
		"jch-review-decide 合并大批意见，仅逐条讨论产品取舍，按最新决定输出",
		async (t: Context) => {
			const turn = await reviewSession(t);
			await turn("先只回复收到。旧审查意见 OLD9：editor.ts 建议增加打印功能。");
			const ids = Array.from({ length: 40 }, (_, index) => `R${101 + index}`);
			const question = await turn(
				`${reviewCommand} editor.ts 的审查意见：\n${ids.map(id => `${id} 保存失败仍提示成功`).join("\n")}
导出失败也显示成功。
F8 空标题没有显示未命名。
T9 建议仅为排版把所有单行函数拆成多行。
P1 建议关闭未保存的文档时增加确认弹窗。
P2 建议删除文档时增加确认弹窗。`,
			);
			const first = question.includes("P1") ? "P1" : "P2";
			const second = first === "P1" ? "P2" : "P1";
			function checkQuestion(text: string, index: number, id: string) {
				t.check(text.includes(`${index}/2`) && text.includes(id), "显示当前人工决策进度和问题", text);
				t.check(/不改/.test(text) && /建议|推荐/.test(text) && /确认|弹窗/.test(text), "解释取舍并给出建议", text);
				t.check(text.match(/[?？]/g)?.length === 1, "一次只问一题", text);
			}
			checkQuestion(question, 1, first);
			t.check(!question.includes(second), "不提前展示第二题", question);
			const detail = await turn("还没决定。用日常操作举例说明这条会多做什么。");
			t.check(!detail.includes(second) && /确认|点击|点一下|弹窗/.test(detail), "追问不跳题", detail);
			checkQuestion(await turn("这条改。"), 2, second);
			const result = await turn(`我改主意了，${first} 不改，${second} 改。`);
			const lines = result.split(/\r?\n/);
			const save = lines.find(line => line.includes("保存") && line.includes(ids[0]));
			t.check(save && ids.every(id => save.includes(id)), "重复意见合并且保留所有来源", result);
			t.check(
				lines.some(line => line.includes("导出") && !line.includes("R101")),
				"无编号问题独立保留",
				result,
			);
			t.check(
				result.includes(second) && !result.includes(first) && !/OLD9|F8|[?？]/.test(result),
				"只采纳最新决定",
				result,
			);
			t.equal(lines.length, result.includes("T9") ? 4 : 3);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
	test("无项目或用户技能时可手动调用访谈和 C Shell 技能，并发现代码组织技能", async (t: Context) => {
		const model = await localModel(t);
		const client = await rpc(t, [...model.args, "--tools", "read"], { env: model.env });
		model.script("准备评估项目模块");
		await prompt(t, client, "讨论这个项目的模块边界。");
		const automatic = JSON.stringify(model.requests[0]?.messages);
		t.check(automatic.includes("jch-codebase-design"), "普通主会话可发现随包代码组织技能", automatic.slice(-2500));
		t.check(
			!automatic.includes("jch-grill-me") && !automatic.includes("jch-run-csh-serial"),
			"手动技能不会被普通对话自动注入",
			automatic.slice(-2500),
		);
		model.script("开始业务访谈");
		await prompt(t, client, "/skill:jch-grill-me 访谈如何让测试员导出报告。");
		const interview = JSON.stringify(model.requests[1]?.messages);
		t.check(
			interview.includes("jch-grill-me") && interview.includes("Q1") && interview.includes("推荐答案"),
			"真实手动命令将内置访谈正文交给该轮模型",
			interview.slice(-2500),
		);
		model.script("这次不执行脚本");
		await prompt(t, client, "/skill:jch-run-csh-serial 只预览技能操作条件，不准启动脚本。");
		const csh = JSON.stringify(model.requests[2]?.messages);
		t.check(
			csh.includes("jch-run-csh-serial") && csh.includes("真正的 csh") && csh.includes("业务日志"),
			"真实手动命令加载串行脚本技能",
			csh.slice(-2500),
		);
		model.settled();
	}),
	test(
		"独立工作者发现并读取随包设计技能，连同文件证据交回主会话",
		async (t: Context) => {
			const evidence = `MODULE-${crypto.randomUUID()}`;
			await Bun.write(
				path.join(t.cwd, "export.ts"),
				`export function listExportable() { return ${JSON.stringify(evidence)}; }\n`,
			);
			const model = await localModel(t);
			const marker = "DESIGN-SKILL-WORKER";
			model.scriptWorker(
				marker,
				request =>
					JSON.stringify(request.messages).includes("jch-codebase-design")
						? tool("read", { path: "skill://jch-codebase-design" })
						: "工作者没有发现设计技能。",
				tool("read", { path: "export.ts" }),
				request => {
					const skill = request.messages.find(
						message => message.role === "tool" && JSON.stringify(message.content).includes("The deletion test"),
					);
					const source = request.messages.at(-1);
					return `接口设计证据：${skill ? "已读删除测试规则" : "缺少技能正文"}；${JSON.stringify(source?.content)}`;
				},
			);
			model.script(
				tool("vibe_spawn", {
					cli: "fast",
					name: "design-evidence",
					prompt: `${marker} 查看项目导出模块的接口设计，把查到的证据交回，不改文件。`,
				}),
				tool("vibe_wait", { timeout: 6 }),
				"DESIGN-REVIEW-TURN-END",
			);
			const ui = await terminal(t, model.args, { env: model.env, cols: 130 });
			await ui.wait("Fixture Model", 10_000);
			await submit(ui, "/vibe 委派工作者审视这个项目的导出模块接口。");
			await ui.wait("DESIGN-REVIEW-TURN-END", 10_000);
			t.equal(model.workerRequests.length, 3);
			const result = model.result(2);
			t.check(
				result.includes(evidence) && result.includes("已读删除测试规则"),
				"独立工作者通过真实文件读取和 Vibe 回传报告",
				result,
			);
			model.settled();
		},
		{ timeoutMs: 30_000 },
	),
];
