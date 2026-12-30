import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { modelText } from "../terminal-interaction/fixture";

export default [
	test(
		"通过 task 委派内置 scan 核实接口并收到带出处的报告",
		async (t: Context) => {
			const file = Bun.file(path.join(t.cwd, "routes.txt"));
			const route = `/reports/${crypto.randomUUID().slice(0, 8)}/status`;
			const source = `报告状态: GET ${route}\n`;
			await Bun.write(file, source);
			const client = await rpc(t, ["--tools", "task,wait,read"]);
			const accepted = await client.send({
				type: "prompt",
				message:
					'请用 task 工具派工，明确指定 agent: "scan"。让该代理只读查阅 routes.txt，核实其中记载的报告状态查询接口。等它返回后，告诉我请求方法、完整路径和出处。',
			});
			t.check(accepted.success, "主会话接受委派任务", accepted);
			await t.wait(() => client.events.some(event => event.type === "session_settled"), "查证结果回到主会话");
			const observed = await client.send({ type: "get_messages" });
			t.check(observed.success, "读取查证报告", observed);
			const { messages } = observed.data as {
				messages: {
					role: string;
					content: string | { type: string; name?: string; text?: string }[];
					stopReason?: string;
					isError?: boolean;
				}[];
			};
			t.check(
				messages.some(
					m =>
						m.role === "assistant" &&
						Array.isArray(m.content) &&
						m.content.some(b => b.type === "toolCall" && b.name === "task"),
				),
				"主会话通过 task 派工",
				messages,
			);
			const report = messages.some(m => {
				if (m.role === "assistant" || m.role === "user" || m.isError) return false;
				const body = modelText(m.content);
				for (const [, attrs, output] of body.matchAll(/<task-result\b([^>]*)>([\s\S]*?)<\/task-result>/g)) {
					if (
						attrs.includes('agent="scan"') &&
						attrs.includes('status="completed"') &&
						output.includes(route) &&
						output.includes("GET")
					)
						return true;
				}
				return false;
			});
			t.check(report, "scan 查证完成并返回真实接口", messages);
			const last = messages.findLast(m => m.role === "assistant");
			const answer = modelText(last?.content);
			t.check(
				last?.stopReason === "stop" &&
					answer.includes(route) &&
					answer.includes("GET") &&
					answer.includes("routes.txt"),
				"最终回复给出请求方法、完整路径和出处",
				answer,
			);
			t.equal(await file.text(), source);
		},
		{ kind: "team" },
	),
];
