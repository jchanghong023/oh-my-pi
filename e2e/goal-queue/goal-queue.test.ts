import * as fs from "node:fs/promises";
import * as path from "node:path";
import { call, type Chat, provider, reply, text } from "../fast-exploration/provider";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

const EMPTY = "Goal queue is empty.";
const A = "Prepare a CSV import guide.";
const B = "Write a Windows import example.";
const MULTILINE = `${B}\nAcceptance: include a PowerShell command.`;
const C = "Document how to export the results.";

async function queuedGoals(t: Context) {
	const sessions = path.join(t.dir, "goal-sessions");
	await fs.mkdir(sessions);
	const requests: Chat[] = [];
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	t.defer(() => {
		first.resolve();
		second.resolve();
	});
	const fixture = await provider(t, async chat => {
		const index = requests.push(chat) - 1;
		if (index === 0) await first.promise;
		if (index === 2) await second.promise;
		if (index % 2 === 0) return reply("", [call(`finish-${index}`, "goal", { op: "complete" })]);
		return reply(`GOAL-FINISHED-${(index + 1) / 2}`);
	});
	const ui = await terminal(t, [...fixture.args, "--session-dir", sessions], {
		env: fixture.env,
		cols: 124,
		rows: 44,
	});
	await ui.wait(/⬢ fixture/);
	async function submit(command: string) {
		await ui.paste(command);
		await ui.keys("enter");
	}
	async function waitForObjective(index: number, objective: string) {
		await t.wait(() => requests.length > index, `模型收到目标：${objective}`);
		const user = requests[index]!.messages.findLast(message => message.role === "user");
		t.check(user && text(user).includes(objective), "当前请求包含完整目标", user);
	}
	await submit(`/goal ${A}`);
	await waitForObjective(0, A);
	await submit(`/goal-queue ${MULTILINE}`);
	await ui.wait("Queued goal #1.");
	await submit(`/goal-queue ${C}`);
	await ui.wait("Queued goal #2.");
	return { ui, submit, sessions, requests, first, second, waitForObjective };
}

export default [
	test("查看多行目标和后续目标，清空等待项不停止当前目标", async (t: Context) => {
		const { ui, submit, sessions, requests, first } = await queuedGoals(t);
		await submit("/goal-queue");
		const listing = await ui.wait(
			/1\. Write a Windows import example\.\r?\n[^\n]*Acceptance: include a PowerShell command\.[\s\S]*2\. Document how to export the results\./,
		);
		t.check(!listing.includes("1. " + A), "队列不包含当前目标", listing);
		await submit("/goal-queue clear");
		await ui.wait("Goal queue cleared.");
		await submit("/goal-queue");
		await ui.wait(EMPTY);
		first.resolve();
		await ui.wait("GOAL-FINISHED-1");
		t.equal(requests.length, 2);
		const result = requests[1]!.messages.find(message => message.tool_call_id === "finish-0");
		t.check(
			result && text(result).includes(A) && /^Status: complete$/m.test(text(result)),
			"当前目标正常完成",
			result,
		);
		const files = (await fs.readdir(sessions)).filter(name => name.endsWith(".jsonl"));
		t.equal(files.length, 1);
		const log = await Bun.file(path.join(sessions, files[0]!)).text();
		t.check(log.includes(A) && !log.includes(B) && !log.includes(C), "只记录当前目标", log);
	}),
	test(
		"普通目标完成并收尾后按队列顺序逐项接力",
		async (t: Context) => {
			const { ui, submit, requests, first, second, waitForObjective } = await queuedGoals(t);
			first.resolve();
			await waitForObjective(2, MULTILINE);
			await submit("/goal-queue");
			const waiting = await ui.wait(`1. ${C}`);
			t.check(!waiting.includes(`1. ${B}`), "接力后已启动的目标不再排队", waiting);
			second.resolve();
			await waitForObjective(4, C);
			await ui.wait("GOAL-FINISHED-3");
			await submit("/goal-queue");
			await ui.wait(EMPTY);
			t.equal(requests.length, 6);
			for (const [index, request] of requests.entries()) {
				const body = request.messages.map(text).join("\n");
				if (index < 2) t.check(!body.includes(B), "A 收尾前不交付 B", body);
				if (index < 4) t.check(!body.includes(C), "B 收尾前不交付 C", body);
				if (index >= 2) t.check(body.includes(`GOAL-FINISHED-${Math.floor(index / 2)}`), "上一个目标已收尾", body);
			}
		},
		{ timeoutMs: 45_000 },
	),
];
