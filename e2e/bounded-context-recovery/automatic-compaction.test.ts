import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, configure, lean, prompt, provider, refusal, replies, result, startup } from "./fixture";

export default [
	test("30k 窗口超过默认 80% 后自动正式压缩，保留目标而不重复已完成的回复", async (t: Context) => {
		const goal = "DESTINATION-VILNIUS";
		const conversation: number[] = [];
		const remote = provider(t, {
			http(request, index) {
				const input = request.body.input as { content?: { text?: string }[] }[];
				const userText = input.at(-1)?.content?.at(-1)?.text;
				const goalTurn = userText?.startsWith(`Set goal to ${goal}`);
				if (goalTurn || userText === "REVIEW-EVIDENCE") {
					conversation.push(request.bodyBytes);
					const events = textEvents(goalTurn ? "GOAL-ACKNOWLEDGED" : "EVIDENCE-ACKNOWLEDGED", `resp_${index}`);
					const inputTokens = goalTurn ? 21_000 : 25_000;
					Object.assign(events.at(-1)!.response as object, {
						usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
					});
					return sse(events);
				}
				const text = JSON.stringify(input);
				if (userText === "FINAL-DESTINATION-REQUEST") {
					conversation.push(request.bodyBytes);
					return text.includes(`SUMMARY-${goal}`)
						? answer("FINAL-DELIVERY-VILNIUS", index)
						: refusal(400, "Missing summary");
				}
				return text.includes(goal)
					? answer(`SUMMARY-${goal}`, index)
					: refusal(400, "Goal missing from compaction input");
			},
		});
		await configure(t, remote.url, {
			compaction: { enabled: true, idleEnabled: false, keepRecentTokens: 128, methodOrder: ["soft"] },
		});
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k"]);
		await prompt(t, client, "goal", `Set goal to ${goal}. ${" telemetry".repeat(1_500)}`);
		await result(t, client, "goal");
		t.equal(
			client.events.filter(event => event.type === "auto_compaction_start"),
			[],
		);
		await prompt(t, client, "evidence", "REVIEW-EVIDENCE");
		await result(t, client, "evidence");
		await prompt(t, client, "finish", "FINAL-DESTINATION-REQUEST");
		await result(t, client, "finish");
		const starts = client.events.filter(event => event.type === "auto_compaction_start");
		t.equal(
			starts.map(event => event.reason),
			["threshold"],
		);
		const finishes = client.events.filter(event => event.type === "auto_compaction_end");
		t.check(
			finishes.length === 1 &&
				finishes[0]!.aborted === false &&
				JSON.stringify(finishes[0]!.result).includes(`SUMMARY-${goal}`),
			"一次阈值压缩确实提交模型摘要",
			finishes,
		);
		t.equal(conversation.length, 3);
		t.check(conversation[2]! < conversation[1]!, "正式压缩后请求缩小", conversation);
		t.equal((await replies(t, client)).at(-1), "FINAL-DELIVERY-VILNIUS");
	}),
];
