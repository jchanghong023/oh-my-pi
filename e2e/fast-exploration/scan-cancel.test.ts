import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "./provider";

export default [
	test("scan 第六次请求在途被用户取消后，不追加无工具收尾", async (t: Context) => {
		const gate = Promise.withResolvers<void>();
		t.defer(() => gate.resolve());
		const child: Chat[] = [];
		const initial = "Start the isolated cancellation fixture.";
		const name = "cancel-scan-fixture";
		let started = false;
		await Bun.write(nodePath.join(t.cwd, "routes.txt"), "cancel fixture evidence");
		const fixture = await provider(t, async chat => {
			if (chat.messages.some(message => message.role === "user" && text(message).endsWith(initial))) {
				if (started) return reply("Parent received cancellation.");
				started = true;
				return reply("", [
					call("dispatch-cancel-scan", "task", {
						name,
						agent: "scan",
						task: "Inspect routes.txt",
						solutionSpace: "Read only the supplied test file",
					}),
				]);
			}
			const nth = child.push(chat);
			if (nth === 6) await gate.promise;
			return reply("", [call(`cancel-fixture-read-${nth}`, "read", { path: "routes.txt" })]);
		});
		const client = await rpc(t, fixture.args, { env: fixture.env });
		const subscribed = await client.send({ type: "set_subagent_subscription", level: "progress" });
		t.check(subscribed.success, "公开 RPC 订阅子代理状态", subscribed);
		const accepted = await client.send({ type: "prompt", message: initial });
		t.check(accepted.success, "主进程接受普通派工输入", accepted);
		await t.wait(() => child.length >= 6, "扫描第六次 HTTP 请求挂起，预算停止尚不能先于用户取消");
		t.equal(child.length, 6);
		const stop = await client.send({ type: "cancel_subagent", subagentId: name });
		t.equal(stop.data, { cancelled: true });
		gate.resolve();
		await t.wait(
			() =>
				client.events.some(
					event =>
						event.type === "subagent_lifecycle" &&
						(event.payload as { status?: string; id?: string } | undefined)?.status === "aborted",
				),
			"派工公开报告取消状态",
		);
		await t.wait(
			() => client.events.some(event => event.type === "session_settled"),
			"原会话稳定后没有收尾请求能重新唤醒子代理",
		);
		t.equal(child.length, 6);
		t.check(
			child.every(chat => tools(chat).includes("read")),
			"取消只留下原来的工作请求，没有无工具报告请求",
			child.map(tools),
		);
	}),
];
