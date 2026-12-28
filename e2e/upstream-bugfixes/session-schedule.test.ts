import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

export default [
	test(
		"排队定时提示在中断重开后保留，持久记录后再次重开不重复投递",
		async (t: Context) => {
			const pending = "Scheduled fixture payload Z73";
			const busy = "Hold first turn at the local service";
			const gate = Promise.withResolvers<void>();
			let held = false;
			let recoveredCalls = 0;
			await loopbackModel(t, t.profile, async body => {
				const lastUser = JSON.stringify(body.messages.findLast(message => message.role === "user")?.content);
				if (lastUser?.includes(busy)) {
					held = true;
					await gate.promise;
				}
				if (lastUser?.includes(pending)) recoveredCalls++;
				return [
					{ delta: { role: "assistant", content: "Recovered fixture response" }, finish_reason: null },
					{ delta: {}, finish_reason: "stop" },
				];
			});
			t.defer(() => gate.resolve());
			const saved = await seedSession(t, "Persisted fixture history before scheduling");
			const args = ["--offline", "--no-tools", "--model", MODEL, "--resume", saved.file];
			const opts = { env: { PI_NO_TITLE: "1" }, cols: 120, rows: 34 };
			const first = await terminal(t, args, opts);
			await first.wait("Persisted fixture history before scheduling", 8_000);
			await first.type(busy);
			await first.wait(busy, 3_000);
			await first.keys("enter");
			await t.wait(() => held, "既有用户请求已到本地模型并被阻塞", 5_000);
			t.step("执行定时命令并等待其进入繁忙会话的后续队列");
			await first.type(`/schedule 1s ${pending}`);
			await first.keys("enter");
			await first.wait("Scheduled prompt #1", 5_000);
			const queued = await first.wait(pending, 5_000);
			t.check(queued.includes(pending), "正在处理前一轮时，已到期提示出现在输入队列", queued);
			t.equal(recoveredCalls, 0);
			await first.close();
			gate.resolve();
			const before = await Bun.file(saved.file).text();
			t.check(
				before.includes(pending) && !before.includes('"scheduledPromptId":1'),
				"退出前有定时记录，但还没有已投递用户消息",
				before,
			);

			t.step("中断后重新打开，定时提示实际请求本地模型并落盘");
			const resumed = await terminal(t, args, opts);
			await resumed.wait("Recovered fixture response", 8_000);
			await t.wait(
				async () => (await Bun.file(saved.file).text()).includes('"scheduledPromptId":1'),
				"重开后提示的用户消息已经落盘",
			);
			await resumed.keys("ctrl+d");
			await resumed.close();
			t.step("再次重开后验证定时列表和实际请求次数");
			const again = await terminal(t, args, opts);
			await again.wait("Recovered fixture response", 8_000);
			await again.type("/schedule list");
			await again.keys("enter");
			const screen = await again.wait("No scheduled prompts.", 5_000);
			t.check(screen.includes("Recovered fixture response"), "再次重开保留前次交付且没有待发送定时提示", screen);
			await again.close();
			t.equal(recoveredCalls, 1);
			const journal = await Bun.file(saved.file).text();
			t.equal(
				journal.split("\n").filter(line => line.includes('"scheduledPromptId":1') && line.includes(pending)).length,
				1,
			);
		},
		{ timeoutMs: 45_000 },
	),
];
