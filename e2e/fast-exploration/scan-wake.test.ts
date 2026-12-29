import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "./provider";

export default [false, true].map(continueReading =>
	test(
		continueReading
			? "scan 唤醒后第六次仍调用工具，只追加一次无工具收尾"
			: "scan 唤醒后第六次已交付报告，不再请求模型",
		async (t: Context) => {
			const prompt = "Start the isolated scan wake fixture.";
			const name = "wake-scan-fixture";
			const initial = "First pass completed.";
			const report = "Follow-up verified route WAKE-713.";
			const wakeRequests: Chat[] = [];
			let dispatched = false;
			let woken = false;
			let waited = false;
			let delivered = false;
			await Bun.write(nodePath.join(t.cwd, "routes.txt"), "WAKE-713");
			const fixture = await provider(
				t,
				chat => {
					if (chat.messages.some(message => message.role === "user" && text(message).includes(prompt))) {
						if (!dispatched) {
							dispatched = true;
							return reply("", [
								call("dispatch", "task", {
									name,
									agent: "scan",
									task: "Inspect routes.txt",
									solutionSpace: "Only the supplied file",
									outputSchema: null,
								}),
							]);
						}
						if (!woken && chat.messages.some(message => text(message).includes(initial))) {
							woken = true;
							return reply("", [
								call("wake", "write", { path: `agent://${name}`, content: "Verify the route again." }),
							]);
						}
						delivered ||= chat.messages.some(message => text(message).includes(report));
						if (woken && !delivered && !waited) {
							waited = true;
							return reply("", [call("await-wake", "wait", {})]);
						}
						return reply("Parent finished.");
					}
					if (!woken) return reply(initial);
					const nth = wakeRequests.push(chat);
					if (nth < 6 || (nth === 6 && continueReading)) {
						return reply("Checking the route.", [call(`read-${nth}`, "read", { path: "routes.txt" })]);
					}
					return reply(nth === (continueReading ? 7 : 6) ? report : "Unexpected replacement report.");
				},
				{ task: { structured: false }, todo: { enabled: false, reminders: false } },
			);
			const client = await rpc(t, fixture.args, { env: fixture.env });
			const accepted = await client.send({ type: "prompt", message: prompt });
			t.check(accepted.success, "主会话接受派工", accepted);
			await t.wait(() => delivered || wakeRequests.length > (continueReading ? 7 : 6), "主会话收到唤醒后的报告");
			t.equal(wakeRequests.length, continueReading ? 7 : 6);
			t.check(delivered, "保留查证结果并交付给原派工会话", wakeRequests.map(tools));
			t.check(
				wakeRequests.slice(0, 6).every(chat => tools(chat).includes("read")),
				"前六次均可查证",
				wakeRequests.map(tools),
			);
			if (continueReading) {
				const wrapUp = wakeRequests[6];
				t.check(!("tools" in wrapUp) && !("tool_choice" in wrapUp), "收尾请求省略工具和工具选择", tools(wrapUp));
				t.check(
					wrapUp.messages.some(message => message.role === "tool" && text(message).includes("WAKE-713")),
					"收尾请求保留此前读取的路线证据",
					wrapUp.messages.map(message => message.role),
				);
			}
		},
	),
);
