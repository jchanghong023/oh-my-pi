import { type Context, test } from "../helpers/suite";
import { goalFixture, PRIMARY, REVIEWER, say, submit, users, verdict } from "../session-task-goal/fixture";

const EMPTY = "Goal queue is empty.";
const A = "Prepare a CSV import guide.";
const B = "Write a Windows import example.";
const C = "Document how to export the results.";

export default [
	test("查看多行目标和后续目标，清空等待项不停止当前目标", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await submit(ui, "/team");
		await ui.wait("Vibe mode enabled.");
		await submit(ui, "/task-goal set " + A);
		const main = await model.call(0, PRIMARY, A);
		main.write({ content: "Preparing the import guide." });
		await ui.wait("目标执行中");
		await submit(ui, "/goal-queue " + B + "\nAcceptance: include a PowerShell command.");
		await ui.wait("Queued goal #1.");
		await submit(ui, "/goal-queue " + C);
		await ui.wait("Queued goal #2.");
		await submit(ui, "/goal-queue");
		const listing = await ui.wait(
			/1\. Write a Windows import example\.\r?\n[^\n]*Acceptance: include a PowerShell command\.[\s\S]*2\. Document how to export the results\./,
		);
		t.check(!listing.includes("1. " + A), "队列不包含当前目标", listing);
		await submit(ui, "/goal-queue clear");
		await ui.wait("Goal queue cleared.");
		await submit(ui, "/goal-queue");
		await ui.wait(EMPTY);
		say(main, " The import guide is ready.");
		const review = await model.call(1, REVIEWER, A);
		t.check(
			!review.requestText.includes(B) && !review.requestText.includes(C),
			"清队后仍只验收当前目标",
			review.requestText,
		);
		verdict(review, "pass");
		await ui.wait("目标已完成");
		const log = await (await model.journal()).read();
		t.check(!log.includes(B) && !log.includes(C), "等待项不写入会话", log);
	}),
	test(
		"监督目标通过验收后按队列顺序逐项接力",
		async (t: Context) => {
			const model = await goalFixture(t);
			const ui = await model.open();
			await submit(ui, "/vibe");
			await ui.wait("Vibe mode enabled.");
			await submit(ui, `/task-goal set ${A}`);
			const main = await model.call(0, PRIMARY, A);
			main.write({ content: "Preparing the import guide." });
			await ui.wait("目标执行中");
			const next = `${B}\nAcceptance: include a PowerShell command.`;
			await submit(ui, `/goal-queue ${next}`);
			await ui.wait("Queued goal #1.");
			await submit(ui, `/goal-queue ${C}`);
			await ui.wait("Queued goal #2.");
			say(main, " The import guide covers CSV and JSON.");
			const pass = await model.call(1, REVIEWER, A);
			for (const call of model.calls) {
				t.check(
					!call.requestText.includes(B) && !call.requestText.includes(C),
					"A 的所有模型请求均不包含未交付的等待项",
					call.requestText,
				);
			}
			verdict(pass, "pass");
			const b = await model.call(2, PRIMARY, B);
			t.equal(users(b).at(-1), next);
			await submit(ui, "/goal-queue");
			await ui.wait(`1. ${C}`);
			say(b, "The Windows import example includes a PowerShell command.");
			const bReview = await model.call(3, REVIEWER, "The Windows import example");
			t.check(
				bReview.requestText.includes(next) && !bReview.requestText.includes(A),
				"B 根据自己的验收条件独立验收",
				bReview.requestText,
			);
			t.check(!bReview.requestText.includes(C), "B 验收时仍隔离 C", bReview.requestText);
			verdict(bReview, "pass");
			const c = await model.call(4, PRIMARY, C);
			t.equal(users(c).at(-1), C);
			say(c, "Final C documentation has been delivered.");
			verdict(await model.call(5, REVIEWER, "Final C documentation has been delivered."), "pass");
			await ui.wait("目标已完成");
			await submit(ui, "/goal-queue");
			await ui.wait(EMPTY);
			t.equal(model.calls.length, 6);
		},
		{ timeoutMs: 45_000 },
	),
];
