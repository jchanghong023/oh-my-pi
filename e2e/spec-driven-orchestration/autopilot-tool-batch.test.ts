import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text } from "../fast-exploration/provider";

export default ["goal", "goal-autopilot"].map(command =>
	test(`/${command} 工具批次期间的补充输入进入本轮 steering，不另排完整轮次`, async (t: Context) => {
		const gate = Promise.withResolvers<void>();
		const ran: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const route = new URL(request.url).pathname;
				ran.push(route);
				if (route === "/first") await gate.promise;
				return new Response(`fixture result ${route}`);
			},
		});
		t.defer(() => {
			gate.resolve();
			server.stop(true);
		});
		const extension = nodePath.join(t.dir, "slow-read-fixture.ts");
		const zod = pathToFileURL(
			Bun.resolveSync("zod", nodePath.join(t.root, "packages", "coding-agent", "src", "cli.ts")),
		).href;
		await Bun.write(
			extension,
			`import { z } from ${JSON.stringify(zod)};
export default function (pi) {
  pi.registerTool({ name: 'fixture_read', label: 'Fixture Read', description: 'Read an isolated fixture',
    loadMode: 'essential', approval: 'read', parameters: z.object({ key: z.enum(['first','second']) }),
    async execute(_id, { key }, signal) {
      const response = await fetch(${JSON.stringify(server.url.origin)} + '/' + key, { signal });
      return { content: [{ type: 'text', text: await response.text() }] };
    },
  });
}
`,
		);
		const requestLog: Chat[] = [];
		const supplemental = "Consider the supplemental fixture constraint";
		const fixture = await provider(
			t,
			chat => {
				requestLog.push(chat);
				if (requestLog.length === 1)
					return reply("", [
						call("read-first", "fixture_read", { key: "first" }),
						call("read-second", "fixture_read", { key: "second" }),
					]);
				return reply("TOOL-BATCH-STEER-RECEIVED");
			},
			{ goal: { continuationModes: [] } },
		);
		const ui = await terminal(t, [...fixture.args, "--extension", extension], {
			env: fixture.env,
			rows: 45,
			cols: 133,
		});
		await ui.wait(/⬢ fixture/);
		await ui.type(`/${command} Inspect the two tool fixtures`);
		await ui.keys("enter");
		await t.wait(() => ran.includes("/first"), "已经实际执行批次中的第一个工具，隔离服务尚未放行响应");
		await ui.type(supplemental);
		await ui.keys("enter");
		await ui.wait(supplemental);
		t.equal(requestLog.length, 1);
		gate.resolve();
		await ui.wait("TOOL-BATCH-STEER-RECEIVED");
		const follow = requestLog[1];
		t.check(
			follow.messages.some(message => message.role === "user" && text(message).endsWith(supplemental)),
			"补充正文进入紧随实际工具批次的模型请求，而非延后另起一轮",
			follow.messages.slice(-5),
		);
		t.check(
			follow.messages.some(
				message => message.tool_call_id === "read-first" && text(message).includes("fixture result /first"),
			),
			"批次真实执行的结果和 steering 同属一轮",
			follow.messages.slice(-5),
		);
	}),
);
