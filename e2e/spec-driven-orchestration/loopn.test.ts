import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

const first = "Review the latest build log";
const second = "Summarize the build status";

export default [
	test("/loopn 等待后台工作完成后推进，回到首条指令后按 Esc 停止", async (t: Context) => {
		const gate = Promise.withResolvers<void>();
		const secondResponse = Promise.withResolvers<void>();
		const wrapped = Promise.withResolvers<void>();
		let advancedEarly = false;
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
			if (submitted.length > 1 && !childReleased) advancedEarly = true;
			if (!dispatched) {
				dispatched = true;
				return reply("", [
					call("loop-dispatch", "task", {
						agent: "scout",
						name: "RoundEvidence",
						task: "Check the build log for warnings",
						solutionSpace: "project files only",
						outputSchema: null,
					}),
				]);
			}
			if (prompt === second) {
				await secondResponse.promise;
				return reply("LOOPN-SECOND-ANSWER");
			}
			if (prompt === first) {
				await wrapped.promise;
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
		t.equal(submitted, [first]);
		gate.resolve();
		await t.wait(() => submitted.length >= 2, "本轮后台结果交付后提交第二条带空格指令");
		await ui.wait(/LoopN\s*·\s*2\/2/);
		secondResponse.resolve();
		await t.wait(() => submitted.length >= 3, "回到第一条指令，模型仍在执行");
		await ui.keys("esc");
		t.equal(advancedEarly, false);
		await t.wait(async () => !(await ui.screen()).includes("LoopN ·"), "停止后移除循环序号");
		wrapped.resolve();
		t.check(JSON.stringify(chats).includes("LOOPN-CHILD-DELIVERED"), "本轮已回复但仍须等真实后台交付", submitted);
		const expected = [first, second, first];
		t.equal(submitted, expected);
		await ui.type("List the next release steps");
		await ui.keys("enter");
		await t.wait(
			() =>
				chats.some(chat =>
					chat.messages.some(
						message => message.role === "user" && text(message).endsWith("List the next release steps"),
					),
				),
			"停止后仍能手动提交新任务",
		);
		t.equal(submitted, expected);
	}),
];
