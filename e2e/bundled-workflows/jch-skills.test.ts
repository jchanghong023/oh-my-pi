import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../restricted-document-planning/terminal-input";
import { localModel, tool } from "./model-fixture";
import { prompt } from "./openspec.test";

export default [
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
