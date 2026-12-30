import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
interface WorkflowMessage {
	role: string;
	content: unknown;
	isError?: boolean;
	toolName?: string;
	stopReason?: string;
	customType?: string;
}
interface WorkflowClient {
	readonly events: Record<string, unknown>[];
	send(command: Record<string, unknown>): Promise<Record<string, unknown>>;
}
export async function prompt(t: Context, client: WorkflowClient, message: string): Promise<WorkflowMessage[]> {
	const before = await client.send({ type: "get_messages" });
	t.equal(before.success, true);
	const beforeMessages = before.data as { messages: WorkflowMessage[] };
	const count = beforeMessages.messages.length;
	const start = client.events.length;
	const accepted = await client.send({ type: "prompt", message });
	t.check(accepted.success, "RPC 接受用户提示", accepted);
	await t.wait(() => client.events.slice(start).some(event => event.type === "session_settled"), "等待 RPC 会话完成");
	const after = await client.send({ type: "get_messages" });
	t.equal(after.success, true);
	const afterMessages = after.data as { messages: WorkflowMessage[] };
	const messages = afterMessages.messages.slice(count);
	const final = messages.findLast(entry => entry.role === "assistant");
	t.check(final?.stopReason === "stop", "当前轮正常结束", final);
	return messages;
}
export function messageText(message: WorkflowMessage | undefined): string {
	if (typeof message?.content === "string") return message.content;
	return Array.isArray(message?.content)
		? (message.content as { text?: string }[]).map(block => block.text ?? "").join("\n")
		: "";
}
export default [
	test(
		"禁用 Bash 时初始化 OpenSpec 并按默认流程新建文本导出变更",
		async (t: Context) => {
			const client = await rpc(t, ["--tools", "openspec,read,write,edit"]);
			const change = "add-text-export";
			const base = `openspec/changes/${change}`;
			const setup = await prompt(
				t,
				client,
				`/skill:openspec-new-change 请初始化 OpenSpec 项目，创建 ${change} 变更，支持将报告下载为纯文本。先展示提案指引，不写正文。`,
			);
			t.check(
				setup.some(m => m.toolName === "openspec" && !m.isError && messageText(m).includes("proposal")),
				"取得默认流程提案指引",
				setup,
			);
			t.check(
				/schema:\s*spec-driven/.test(await fs.readFile(nodePath.join(t.cwd, base, ".openspec.yaml"), "utf8")),
				"默认流程保存在变更元数据",
				base,
			);
			t.equal(await fs.readdir(nodePath.join(t.cwd, base)), [".openspec.yaml"]);
		},
		{ kind: "model" },
	),
];
