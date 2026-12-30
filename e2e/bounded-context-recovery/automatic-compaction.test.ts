import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, configure, lean, prompt, provider, replies, result, startup } from "./fixture";

export default [
	test("长对话自动压缩后仍能根据最初的目的地继续规划", async (t: Context) => {
		const goal = "维尔纽斯";
		const requestText = `我想去${goal}旅行，请先列一下三天的行程，尽量安排步行，喜欢历史建筑和博物馆。`;

		const remote = provider(t, {
			http(request, index) {
				const input = request.body.input as { content?: { text?: string }[] }[];
				const userText = input.at(-1)?.content?.at(-1)?.text;
				const goalTurn = userText === requestText;
				if (goalTurn || userText === "请补充沿途适合午餐的地方。") {
					const events = textEvents(
						goalTurn ? "第一天游老城，第二天参观博物馆，第三天去城堡。" : "午餐可以在市政厅广场附近品尝当地菜。",
						`resp_${index}`,
					);
					const inputTokens = goalTurn ? 21_000 : 25_000;
					Object.assign(events.at(-1)!.response as object, {
						usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
					});
					return sse(events);
				}
				const text = JSON.stringify(input);
				if (userText === "请告诉我之前选定的目的地。") {
					return text.includes(`旅行目的地是${goal}`)
						? answer("你之前选定的目的地是维尔纽斯。", index)
						: answer("未找到目的地。", index);
				}
				return text.includes(goal) ? answer(`旅行目的地是${goal}`, index) : answer("未找到目的地。", index);
			},
		});
		await configure(t, remote.url, {
			compaction: { enabled: true, idleEnabled: false, keepRecentTokens: 128, methodOrder: ["soft"] },
		});
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k"]);
		await prompt(t, client, "goal", requestText);
		await result(t, client, "goal");
		await prompt(t, client, "evidence", "请补充沿途适合午餐的地方。");
		await result(t, client, "evidence");
		await prompt(t, client, "finish", "请告诉我之前选定的目的地。");
		await result(t, client, "finish");
		t.check(
			client.events.some(
				event =>
					event.type === "auto_compaction_end" &&
					event.aborted === false &&
					JSON.stringify(event.result).includes(goal),
			),
			"对话自动压缩完成且保留目的地",
			client.events.filter(event => event.type === "auto_compaction_end"),
		);
		t.equal((await replies(t, client)).at(-1), "你之前选定的目的地是维尔纽斯。");
	}),
];
