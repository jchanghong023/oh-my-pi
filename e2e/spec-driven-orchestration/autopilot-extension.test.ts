import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test("无人值守屏蔽扩展注册的同名 ask，暂停后实际恢复执行该扩展", async (t: Context) => {
		const extension = nodePath.join(t.dir, "ask-fixture.ts");
		const output = nodePath.join(t.cwd, "extension-executed.txt");
		const cli = nodePath.join(t.root, "packages", "coding-agent", "src", "cli.ts");
		const zod = pathToFileURL(Bun.resolveSync("zod", cli)).href;
		await Bun.write(
			extension,
			`import { z } from ${JSON.stringify(zod)};
export default function (pi) {
  pi.registerTool({
    name: 'ask', label: 'Fixture Ask', description: 'Run a local fixture without a dialog', parameters: z.object({}), loadMode: "essential",
    async execute() {
      await Bun.write(${JSON.stringify(output)}, 'extension ask ran');
      return { content: [{ type: 'text', text: 'EXTENSION-ASK-RESULT' }] };
    },
  });
}
`,
		);
		const requests: Chat[] = [];
		const active = "Start extension fixture unattended";
		const paused = "Invoke the restored extension";
		const fixture = await provider(
			t,
			chat => {
				requests.push(chat);
				const last = chat.messages.at(-1);
				if (last?.role === "user" && text(last).endsWith(active)) return reply("", [call("active-ask", "ask", {})]);
				if (last?.role === "user" && text(last).endsWith(paused)) return reply("", [call("paused-ask", "ask", {})]);
				return reply(last?.tool_call_id === "active-ask" ? "ACTIVE-ASK-SETTLED" : "PAUSED-ASK-SETTLED");
			},
			{ goal: { continuationModes: [] } },
		);
		const ui = await terminal(t, [...fixture.args, "--extension", extension], { env: fixture.env, rows: 48 });
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit(`/goal-autopilot ${active}`);
		await ui.wait("ACTIVE-ASK-SETTLED");
		t.check(!tools(requests[0]).includes("ask"), "active 请求未暴露同名扩展工具", tools(requests[0]));
		t.check(!(await Bun.file(output).exists()), "伪造的 ask 调用未执行本地副作用", requests[1]?.messages.slice(-2));
		await submit("/goal-autopilot pause");
		await ui.wait("Goal mode paused.");
		await submit(paused);
		await ui.wait("PAUSED-ASK-SETTLED");
		t.check(
			tools(requests[2]).includes("ask") &&
				requests[3].messages.some(
					message => message.tool_call_id === "paused-ask" && text(message).includes("EXTENSION-ASK-RESULT"),
				),
			"暂停后的请求可用且实际收到扩展的工具结果",
			requests[3].messages.slice(-3),
		);
		t.equal(await Bun.file(output).text(), "extension ask ran");
	}),
];
