import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { type Chat, runtimeProvider, sendPrompt, toolCall } from "./state-provider";

function toolText(chat: Chat, id: string) {
	const content = chat.messages.find(message => message.role === "tool" && message.tool_call_id === id)?.content;
	return typeof content === "string" ? content : (JSON.stringify(content) ?? "");
}

export default [
	test("默认不提供 LSP 和 Eval 提交，显式开启设置后实际生效", async (t: Context) => {
		const fixture = await runtimeProvider(
			t,
			chat =>
				toolText(chat, "commit-check")
					? "Checked commit helper"
					: [
							toolCall("commit-check", "eval", {
								language: "js",
								code: "print('DRAFT=' + typeof globalThis.commit?.draft)",
							}),
						],
			{
				tools: { commands: false },
			},
		);
		for (const enabled of [false, true]) {
			t.step(enabled ? "从新进程观察持久开启的能力" : "不配置能力，走默认启动路径");
			if (enabled) {
				for (const setting of ["lsp.enabled", "commit.enabled"]) {
					const result = await t.cli(["config", "set", setting, "true"], { env: fixture.env });
					t.check(result.code === 0, `持久启用 ${setting}`, result);
				}
			}
			const client = await rpc(t, [...fixture.args, "--no-session", "--tools", enabled ? "eval,lsp" : "eval"], {
				env: fixture.env,
			});
			const requests = fixture.chats.length;
			await sendPrompt(t, client, `defaults-${enabled}`, "Inspect the commit helper without invoking it");
			const newRequests = fixture.chats.slice(requests);
			t.equal(
				newRequests[0]?.tools?.some(tool => tool.function.name === "lsp"),
				enabled,
			);
			const result = newRequests.map(chat => toolText(chat, "commit-check")).find(Boolean);
			t.check(
				result?.includes(enabled ? "DRAFT=function" : "DRAFT=undefined"),
				"Eval 中提交入口与持久开关一致",
				result,
			);
			await client.close();
		}
	}),
];
