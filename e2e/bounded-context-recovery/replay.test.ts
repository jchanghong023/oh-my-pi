import { sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, configure, lean, mainModel, prompt, provider, refusal, result, startup } from "./fixture";

const args = [...startup, "--no-extensions", "--tools", "bash", "--max-context", "200k", "--no-session"];

export default [
	test("HTTP 413 先舍弃旧回复，保留用户长文本、已执行操作和前一轮决定", async (t: Context) => {
		const goal = `Prepare the report. ${" log".repeat(9000)}`;
		const question =
			"Choose A: keep the report in the project, include the full appendix and circulate a draft to the team for review before the next meeting. " +
			"B: publish a short summary immediately, move the detailed findings to a separate document and link to it from the summary.";
		const remote = provider(t, {
			http(_frame, index) {
				if (index === 1) {
					const batch = Array.from({ length: 18 }, (_, i) =>
						toolEvents(
							"bash",
							JSON.stringify({ command: `printf x >> effect${i}; printf SAVED-${i}` }),
							`resp_${i}`,
							`call_${i}`,
						),
					);
					const events = batch.flatMap((call, output_index) =>
						call.slice(1, -1).map(event => ({ ...event, output_index })),
					);
					const output = batch.map(call => call.at(-2)!.item);
					return sse([
						batch[0]![0]!,
						...events,
						{ type: "response.completed", response: { id: "resp_0", status: "completed", output } },
					]);
				}
				if (index === 2) return answer(question, index);
				if (index === 3)
					return answer(
						"OLD-ACK: I recorded the choice and prepared the draft for internal review. " +
							"The opening section describes the scope of the report, followed by a breakdown of the findings. " +
							"The appendix lists supporting evidence and references. I also checked the formatting and " +
							"removed duplicate headings before saving the document.",
						index,
					);
				if (index === 4) return refusal(413, "Request body too large");
				if (index >= 6 && index <= 10) return refusal(403, "Permission denied by model provider");
				return answer("ACK", index);
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, args);
		for (const [id, text] of [
			["goal", goal],
			["choice", "选 A"],
			["next", "Continue."],
			["report", "Report status."],
		] as const) {
			await prompt(t, client, id, text);
			await result(t, client, id);
		}
		t.equal(remote.requests.length, 11);
		for (const frame of remote.requests.slice(6)) {
			const retry = JSON.stringify(frame.body.input);
			for (const marker of ["Report status.", "SAVED-0", "SAVED-17"])
				t.check(retry.includes(marker), `连续 403 后保留 ${marker}`, retry.slice(-1200));
		}
		for (const frame of remote.requests.slice(4, 6)) {
			const input = JSON.stringify(frame.body.input);
			t.check(!input.includes("OLD-ACK"), "先移除旧回复", input.slice(-1200));
			for (const marker of [goal, question, "选 A", "SAVED", "Continue."])
				t.check(input.includes(marker), `裁剪后的请求保留 ${marker.slice(0, 24)}`, input.slice(-1200));
			t.check(frame.bodyBytes < remote.requests[3]!.bodyBytes, "沿用缩减后的历史", frame.bodyBytes);
		}
	}),
	test("HTTP 413 后成组提炼当前任务的短工具交换，保留最新结果", async (t: Context) => {
		const digest = provider(t, { http: (_frame, index) => answer("FIRST-TWO-DONE", index) });
		const remote = provider(t, {
			http(_frame, index) {
				if (index <= 3) {
					const command = `printf DONE-${index} # ${" abc".repeat(150)}`;
					return sse(toolEvents("bash", JSON.stringify({ command }), `resp_${index}`, `call_${index}`));
				}
				if (index === 4) return refusal(413, "Request body too large");
				return answer("FINISHED", index);
			},
		});
		await configure(t, remote.url, {}, digest.url);
		const client = await rpc(t, args);
		await prompt(t, client, "work", "RUN-THREE-CHECKS");
		await result(t, client, "work");
		t.equal(digest.requests.length, 1);
		const source = JSON.stringify(digest.requests[0]!.body.input);
		t.check(
			source.includes("DONE-1") && source.includes("DONE-2") && !source.includes("DONE-3"),
			"只提炼旧交换",
			source,
		);
		const input = JSON.stringify(remote.requests.at(-1)!.body.input);
		for (const marker of ["RUN-THREE-CHECKS", "FIRST-TWO-DONE", "DONE-3"])
			t.check(input.includes(marker), `恢复请求保留 ${marker}`, input);
	}),
	test("压缩费用触顶后打印模式不重发主请求，退出码为 3", async (t: Context) => {
		const remote = provider(t, {
			http(frame, index) {
				if (index === 1) return refusal(413, "Request body too large");
				if (frame.body.model !== "e2e-cost") return answer("UNEXPECTED-RETRY", index);
				const events = textEvents("PAID-DIGEST", `resp_${index}`);
				Object.assign(events.at(-1)!.response as object, { usage: { input_tokens: 2000, output_tokens: 4 } });
				return sse(events);
			},
		});
		await configure(t, remote.url, { modelRoles: { default: mainModel, compress: "openai/e2e-cost" } });
		const outcome = await t.cli([
			...startup,
			...lean,
			"--max-context",
			"200k",
			"--max-cost",
			"1",
			"--no-session",
			"--print",
			" log".repeat(2000),
		]);
		t.equal(
			remote.requests.map(frame => frame.body.model),
			["e2e-main", "e2e-cost"],
		);
		t.equal(outcome.code, 3);
		t.check(outcome.stderr.includes("Cost cap reached"), "向标准错误报告费用停止", outcome.stderr);
		t.check(!outcome.stdout.includes("PAID-DIGEST"), "摘要不作为答案输出", outcome.stdout);
	}),
];
