import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, forbidden, provider, reply, text, tools } from "../fast-exploration/provider";

const first = "Observe the first quoted fixture";
const second = "Observe the second quoted fixture";

export default ["esc", "toggle", "error"].map(stop =>
	test(`/loopn ${stop === "esc" ? "Esc" : stop === "toggle" ? "再次提交命令" : "模型报错"}后停止，不早于本轮后台工作推进`, async (t: Context) => {
		const gate = Promise.withResolvers<void>();
		const secondResponse = Promise.withResolvers<void>();
		const wrapped = Promise.withResolvers<void>();
		const advance = Promise.withResolvers<void>();
		t.defer(() => {
			gate.resolve();
			secondResponse.resolve();
			wrapped.resolve();
		});
		const submitted: string[] = [];
		const chats: Chat[] = [];
		let childStarted = false;
		let childReleased = false;
		let dispatched = false;
		const fixture = await provider(t, async chat => {
			if (!tools(chat).includes("task")) {
				childStarted = true;
				await gate.promise;
				childReleased = true;
				return reply("LOOPN-CHILD-DELIVERED");
			}
			chats.push(chat);
			const last = chat.messages.at(-1);
			const prompt = last?.role === "user" ? text(last).split("\n").at(-1) : "";
			if (prompt === first || prompt === second) submitted.push(prompt);
			if (submitted.length > 1 && !childReleased) advance.resolve();
			if (!dispatched) {
				dispatched = true;
				return reply("", [
					call("loop-dispatch", "task", {
						agent: "scout",
						name: "RoundEvidence",
						task: "Hold the round while collecting evidence",
						solutionSpace: "fixture only",
						outputSchema: null,
					}),
				]);
			}
			if (prompt === second) {
				await secondResponse.promise;
				return stop === "error" ? forbidden() : reply("LOOPN-SECOND-ANSWER");
			}
			if (prompt === first) {
				if (stop === "esc") await wrapped.promise;
				return reply("LOOPN-WRAPPED-ANSWER");
			}
			return reply(childReleased ? "LOOPN-BACKGROUND-ANSWER" : "LOOPN-FIRST-ANSWER");
		});
		const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 48, cols: 130 });
		await ui.wait(/⬢ fixture/);
		await ui.type(`/loopn "${first}" "${second}"`);
		await ui.keys("enter");
		await ui.wait(/LoopN\s*·\s*1\/2/);
		await ui.wait("LOOPN-FIRST-ANSWER");
		await t.wait(() => childStarted, "第一轮子代理已经发出模型请求但尚未结束");
		// The independent CLI owns its 800ms interval. Keep the real worker in flight across that boundary.
		const advancedEarly = await Promise.race([advance.promise.then(() => true), Bun.sleep(1_200).then(() => false)]);
		t.equal(advancedEarly, false);
		t.equal(submitted, [first]);
		gate.resolve();
		await t.wait(() => submitted.length >= 2, "本轮后台结果交付后提交第二条带空格指令");
		await ui.wait(/LoopN\s*·\s*2\/2/);
		secondResponse.resolve();
		if (stop === "error") {
			await ui.wait(/403|fixture denied request/);
		} else {
			if (stop === "esc") {
				await t.wait(() => submitted.length >= 3, "回到第一条指令，模型仍在执行");
				await ui.keys("esc");
			} else {
				await ui.wait("LOOPN-WRAPPED-ANSWER");
				await ui.type("/loopn");
				await ui.keys("enter");
			}
		}
		await t.wait(async () => !(await ui.screen()).includes("LoopN ·"), "停止后移除循环序号");
		wrapped.resolve();
		t.check(JSON.stringify(chats).includes("LOOPN-CHILD-DELIVERED"), "本轮已回复但仍须等真实后台交付", submitted);
		const expected = stop === "error" ? [first, second] : [first, second, first];
		t.equal(submitted, expected);
		await ui.type("Independent probe after loop stop");
		await ui.keys("enter");
		await t.wait(
			() =>
				chats.some(chat =>
					chat.messages.some(
						message => message.role === "user" && text(message).endsWith("Independent probe after loop stop"),
					),
				),
			"停止后仍能人工提交探针",
		);
		t.equal(submitted, expected);
	}),
);
