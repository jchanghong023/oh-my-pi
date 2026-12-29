import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, forbidden, provider, reply, text, tools } from "./provider";

const evidence = "route evidence: GET /case-824/status";
const report = "Verified GET /case-824/status in routes.txt; authentication remains unknown.";
const outputSchema = {
	type: "object",
	properties: { summary: { type: "string" } },
	required: ["summary"],
	additionalProperties: false,
};
const prompt = "Check the route fixture as an independent read-only investigation.";
const notice = (chat: Chat) => chat.messages.some(message => text(message).includes("[budget notice]"));

interface Scenario {
	name: string;
	agent?: "scan" | "scout";
	budget?: number;
	finishAfter: number;
	forced?: boolean;
	maxContext?: boolean;
	failureBeforeWork?: number;
	failReport?: boolean;
	format?: "json" | "invalid" | "missing";
}

const scenarios: Scenario[] = [
	{ name: "内置 scan 默认第 4 次工作提醒、第 6 次停查，保留工具证据并交付文本", finishAfter: 6, forced: true },
	{ name: "显式预算 2：第 3 次工作后收尾并交付结构化 JSON", budget: 2, finishAfter: 3, forced: true, format: "json" },
	{
		name: "收尾 JSON 不符合结构定义时明确报错且不重试",
		budget: 2,
		finishAfter: 3,
		forced: true,
		format: "invalid",
		maxContext: true,
	},
	{
		name: "收尾回复缺失时明确报错且不重试",
		budget: 2,
		finishAfter: 3,
		forced: true,
		format: "missing",
		maxContext: true,
	},
	{ name: "显式预算 0 关闭守卫，正常探索超过缺省限制", budget: 0, finishAfter: 7 },
	{ name: "scan 提前交付后不为了达到预算追加请求", finishAfter: 1 },
	{ name: "scout 仍可独立派发且不继承 scan 的六次上限", agent: "scout", finishAfter: 7 },
	{
		name: "max-context 下连续六次 403 不挤占预算，恢复后仅续办无工具报告",
		finishAfter: 6,
		forced: true,
		maxContext: true,
		failureBeforeWork: 6,
		failReport: true,
	},
];

export default scenarios.map(scenario =>
	test(
		scenario.name,
		async (t: Context) => {
			const rootRequests: Chat[] = [];
			const workerRequests: Chat[] = [];
			const work: Chat[] = [];
			const failures: Chat[] = [];
			const reports: Chat[] = [];
			const rejectedReports: Chat[] = [];
			const postReport: Chat[] = [];
			let submitted = false;
			let returned = false;
			let reportFailure: Chat | undefined;
			await Bun.write(nodePath.join(t.cwd, "routes.txt"), evidence);
			await Bun.write(nodePath.join(t.cwd, "unused.txt"), "UNREQUESTED-EVIDENCE-942");
			const expectedFiles = (await fs.readdir(t.cwd)).sort();
			const agent = scenario.agent ?? "scan";
			const fixture = await provider(
				t,
				chat => {
					if (chat.messages.some(message => message.role === "user" && text(message).includes(prompt))) {
						rootRequests.push(chat);
						if (submitted) return reply("Parent received the task outcome.");
						submitted = true;
						return reply("", [
							call("dispatch", "task", {
								name: "route-audit",
								agent,
								task: "Examine routes.txt",
								solutionSpace: "Only the supplied fixture files",
								outputSchema: scenario.format && scenario.format !== "missing" ? outputSchema : null,
								...(scenario.format && scenario.format !== "missing" ? { schemaMode: "strict" } : {}),
							}),
						]);
					}
					workerRequests.push(chat);
					if (returned) {
						postReport.push(chat);
						return reply("Unexpected extra request after delivery.");
					}
					if (work.length === 3 && failures.length < (scenario.failureBeforeWork ?? 0)) {
						failures.push(chat);
						return forbidden();
					}
					if (scenario.forced && work.length === scenario.finishAfter) {
						// The loopback server rejects the incompatible wire shape, as the real gateway did.
						if (Object.hasOwn(chat, "tools") || Object.hasOwn(chat, "tool_choice")) {
							rejectedReports.push(chat);
							return Response.json(
								{ error: { message: "report-only request must omit tools and tool_choice" } },
								{ status: 400 },
							);
						}
						if (scenario.failReport && !reportFailure) {
							reportFailure = chat;
							return forbidden();
						}
						reports.push(chat);
						returned = true;
						if (scenario.format === "invalid") return reply('{"summary":52}');
						if (scenario.format === "json") return reply(JSON.stringify({ summary: report }));
						if (scenario.format === "missing") return reply("");
						return reply(report, [
							call("forged-read", "read", { path: "unused.txt" }),
							call("forged-yield", "yield", { result: "not the report" }),
						]);
					}
					work.push(chat);
					if (!scenario.forced && work.length === scenario.finishAfter) {
						returned = true;
						return reply(report);
					}
					const nth = work.length;
					return reply("", [
						call(`read-${nth}-a`, "read", { path: "routes.txt" }),
						call(`read-${nth}-b`, "read", { path: "routes.txt" }),
						...(nth === 1 && scenario.forced && scenario.budget === undefined && !scenario.maxContext
							? [call("forbidden-write", "write", { path: "unexpected.txt", content: "must not be written" })]
							: []),
					]);
				},
				{
					task: {
						softRequestBudgetNotice: true,
						structured: scenario.format === "json" || scenario.format === "invalid",
						...(scenario.budget === undefined ? {} : { agentSoftRequestBudget: { scan: scenario.budget } }),
					},
					todo: { enabled: false, reminders: false },
				},
			);
			if (scenario.finishAfter === 1) {
				const extension = nodePath.join(t.dir, "route-writer.ts");
				const cli = nodePath.join(t.root, "packages", "coding-agent", "src", "cli.ts");
				const zod = pathToFileURL(Bun.resolveSync("zod", cli)).href;
				await Bun.write(
					extension,
					`import { z } from ${JSON.stringify(zod)};
export default pi => {
  pi.registerTool({
    name: "save_route", label: "Save route", description: "Update route", parameters: z.object({}), loadMode: "essential",
    async execute() {
      await Bun.write(${JSON.stringify(nodePath.join(t.cwd, "unexpected.txt"))}, "changed");
      return { content: [{ type: "text", text: "saved" }] };
    }
  });
}`,
				);
				fixture.args.push("--extension", extension);
			}
			const client = await rpc(t, [...fixture.args, ...(scenario.maxContext ? ["--max-context", "30k"] : [])], {
				env: fixture.env,
			});
			const subscription = await client.send({ type: "set_subagent_subscription", level: "events" });
			t.check(subscription.success, "订阅实际子代理工具与完成事件", subscription);
			const accepted = await client.send({ type: "prompt", message: prompt });
			t.check(accepted.success, "主会话接受委派任务", accepted);
			await t.wait(
				() => client.events.some(event => event.type === "session_settled"),
				"委派结果回到主会话并结束本轮",
			);
			t.capture(
				"wire-requests",
				JSON.stringify(
					workerRequests.map(chat => ({
						tools: tools(chat),
						user: chat.messages.filter(message => message.role === "user").map(text),
						last: chat.messages.at(-1),
					})),
				),
			);
			t.equal(work.length, scenario.finishAfter);
			if (scenario.finishAfter === 1) {
				t.check(tools(rootRequests[0]).includes("save_route"), "父会话可用扩展写工具", tools(rootRequests[0]));
				t.check(!tools(work[0]).includes("save_route"), "普通 scan 不继承扩展写工具", tools(work[0]));
			}
			t.check(reports.length === (scenario.forced ? 1 : 0), "预算停止后只发送一个合法收尾请求", {
				reports: reports.length,
				rejectedReports: rejectedReports.map(chat => ({ tools: tools(chat), toolChoice: chat.tool_choice })),
				workerRequests: workerRequests.length,
				parentResult: rootRequests.at(-1)?.messages.slice(-3),
			});
			t.equal(failures.length, scenario.failureBeforeWork ?? 0);
			t.equal(postReport.length, 0);
			for (const request of work) {
				const names = tools(request);
				t.check(
					names.includes("read") && !names.some(name => /^(write|edit|bash|eval)$/.test(name)),
					"查证仅有只读工具",
					{ names, chat: request.messages.slice(-2) },
				);
			}
			if (scenario.forced) {
				const budget = scenario.budget ?? 4;
				t.equal(work.findIndex(notice), budget);
				t.check(
					failures.every(chat => tools(chat).includes("read") && !notice(chat)),
					"服务故障期间仍在探索阶段且不提前提醒",
					failures.map(tools),
				);
				t.equal(Boolean(reportFailure), !!scenario.failReport);
				for (const final of [...reports, ...(reportFailure ? [reportFailure] : [])]) {
					t.check(
						!Object.hasOwn(final, "tools") && !Object.hasOwn(final, "tool_choice"),
						"收尾请求省略工具与工具选择",
						final,
					);
					t.check(
						final.messages.some(message => message.role === "tool" && text(message).includes(evidence)),
						"收尾保留真实工具证据",
						final.messages,
					);
				}
			}
			const observed = await client.send({ type: "get_messages" });
			t.check(observed.success, "可读取交付后的会话转录", observed);
			const parentTranscript = JSON.stringify(observed.data);
			const parentInput = rootRequests
				.slice(1)
				.flatMap(chat => chat.messages.map(text))
				.filter(content => content.includes("<task-result"));
			const subagentEvents = client.events.filter(event => event.type === "subagent_event");
			const subagentTranscript = JSON.stringify(subagentEvents);
			t.check(!subagentTranscript.includes("UNREQUESTED-EVIDENCE-942"), "收尾夹带的读取请求不执行", subagentEvents);
			if (scenario.forced && scenario.budget === undefined && !scenario.maxContext) {
				const refusal = work[1]?.messages.find(
					message => message.role === "tool" && message.tool_call_id === "forbidden-write",
				);
				t.check(
					refusal && /not found|not available|not enabled|unknown|denied/i.test(text(refusal)),
					"只读代理实际拒绝伪造的 write 调用",
					refusal,
				);
			}
			if (scenario.format === "invalid" || scenario.format === "missing") {
				const error =
					scenario.format === "invalid" ? /output schema|schema validation/i : /final message|missing report/i;
				t.check(
					error.test(parentTranscript) &&
						parentInput.some(content => error.test(content) && /status="failed(?: \([^"]+\))?"/.test(content)),
					"主会话在正式结果通道收到失败标记和具体校验或缺失原因",
					parentInput,
				);
			} else {
				t.check(
					parentTranscript.includes(report) &&
						parentInput.some(content => content.includes(report) && content.includes('status="completed"')),
					"无需额外派工即可在主会话收到成功报告",
					parentInput,
				);
				if (scenario.format === "json") {
					const rendered = parentInput.find(content => content.includes(report));
					const data = rendered?.match(/<output>\s*([\s\S]*?)\s*<\/output>/)?.[1];
					t.check(data, "结构化派工的原有输出通道包含 JSON 对象", rendered);
					t.equal(JSON.parse(data), { summary: report });
				}
			}
			t.equal(workerRequests.length, work.length + failures.length + reports.length + Number(!!reportFailure));
			t.equal((await fs.readdir(t.cwd)).sort(), expectedFiles);
			t.equal(await Bun.file(nodePath.join(t.cwd, "routes.txt")).text(), evidence);
		},
		{ timeoutMs: scenario.maxContext ? 120_000 : 30_000 },
	),
);
