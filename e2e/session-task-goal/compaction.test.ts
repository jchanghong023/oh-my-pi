import { type Context, test } from "../helpers/suite";
import { goalFixture, PRIMARY, REVIEWER, say, submit, verdict } from "./fixture";

export default (["manual", "duringReview", "automatic"] as const).map(mode =>
	test(
		{
			automatic: "自动压缩不补回设定消息、不抢先验收，完成后仍监督原目标",
			manual: "手动压缩后不补回设定消息，等待目标不进摘要，原目标继续监督",
			duringReview: "手动压缩期间监督无法判定，压缩后不重复验收，下一轮仍监督原目标",
		}[mode],
		async (t: Context) => {
			const automatic = mode === "automatic";
			const model = await goalFixture(t, {
				compaction: { enabled: automatic, thresholdTokens: 25_000, keepRecentTokens: 1, methodOrder: ["soft"] },
			});
			const ui = await model.open();
			await submit(ui, "/vibe");
			await ui.wait("Vibe mode enabled.");
			const history =
				"Historical compactable discussion CPG-801. " +
				"Earlier local test output was repetitive. ".repeat(35).trimEnd();
			await submit(ui, history);
			say(await model.call(0, PRIMARY, "CPG-801"), "Historical compactable reply CPG-802.");
			await ui.wait("Historical compactable reply CPG-802.");
			const objective = "Ephemeral compacted objective CPG-803.\nAcceptance condition CPG-804.";
			await submit(ui, `/task-goal set ${objective}`);
			const execution = await model.call(1, PRIMARY, "CPG-803");
			let next = 2;
			let heldReview;
			if (automatic) {
				execution.write({ content: "Goal reply before automatic context maintenance." }, "length", 30_000);
			} else {
				say(execution, "Goal reply before manual context maintenance.");
				const review = await model.call(next++, REVIEWER, "CPG-803");
				if (mode === "duringReview") heldReview = review;
				else {
					verdict(review, "pending");
					await ui.wait("待验收");
				}
				await submit(ui, "/compact soft");
			}
			const summary = await model.call(next++, PRIMARY, "CPG-801");
			if (heldReview) {
				verdict(heldReview, "pending");
				await ui.wait("待验收");
			}
			const waiting = "Never send this waiting objective to the summarizer CPG-805.";
			await submit(ui, `/goal-queue ${waiting}`);
			await ui.wait("Queued goal #1.");
			const summaryText = "Earlier local discussion summarized as CPG-806.";
			say(summary, summaryText);
			const shortSummary = await model.call(next++, PRIMARY, summaryText);
			say(shortSummary, "Local discussion summarized.");
			await ui.wait("Soft compacted");
			if (automatic) {
				const firstReview = await model.call(next++, REVIEWER, "Goal reply before automatic context maintenance.");
				t.check(
					firstReview.requestText.includes(objective),
					"自动维护结束后才监督刚完成的真实轮次",
					firstReview.requestText,
				);
				verdict(firstReview, "pending");
				await ui.wait("待验收");
			}
			t.equal(model.calls.length, next);
			const ordinary = "Reply after the compacted conversation CPG-807.";
			await submit(ui, "Check the compacted context without reissuing the objective.");
			const work = await model.call(next++, PRIMARY, "Check the compacted context");
			t.check(
				work.requestText.includes(summaryText) &&
					!work.requestText.includes("CPG-803") &&
					!work.requestText.includes(waiting),
				"后续请求使用压缩摘要，不重新注入目标或等待项",
				work.requestText,
			);
			say(work, ordinary);
			const review = await model.call(next++, REVIEWER, ordinary);
			t.check(
				review.requestText.includes(objective) &&
					!review.requestText.includes(waiting) &&
					!summary.requestText.includes(waiting),
				"目标仍供监督，等待项未进入摘要或验收",
				review.requestText,
			);
			verdict(review, "pending");
			await ui.wait("待验收");
			const journal = await (await model.journal()).read();
			t.check(
				journal.includes('"type":"compaction"') && !journal.includes(waiting) && !journal.includes("CPG-803"),
				"只持久化压缩记录，不补写目标设定",
				journal,
			);
			t.equal(model.calls.length, next);
		},
	),
);
