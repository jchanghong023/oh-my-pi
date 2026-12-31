import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { checkUpload, codexGateway, conversation, launch, withReasoning } from "./codex";
import { answer, checkHandoff, command, content, type ObjectFrame, prompt, replies, result } from "./fixture";

const goal = "维尔纽斯";
const requestText = `我想去${goal}旅行，请先列一下三天的行程，尽量安排步行，喜欢历史建筑和博物馆。`;
const lunch = "请补充沿途适合午餐的地方。";
const recall = "请告诉我之前选定的目的地。";
const digest = `旅行目的地是${goal}`;
const guide = Array.from(
	{ length: 1_100 },
	(_, i) => `步行线路 ${i + 1}：从老城广场出发，经历史建筑和博物馆，预计用时 ${30 + (i % 90)} 分钟。`,
).join("\n");
const restaurants = Array.from(
	{ length: 300 },
	(_, i) => `餐厅 ${i + 1}：市政厅广场附近，供应本地菜，午餐套餐 ${12 + (i % 15)} 欧元。`,
).join("\n");

function unavailable(index: number) {
	const id = `resp_http_${index}`;
	return sse([
		{ type: "response.created", response: { id } },
		{
			type: "response.failed",
			response: { id, status: "failed", error: { code: "server_error", message: "模型服务暂不可用" } },
		},
	]);
}

export default [
	test("长对话连续失败，原样重试一次、提炼一次、继续本地缩小并自动续办", async (t: Context) => {
		const attempts: string[] = [];
		const followups: string[] = [];
		const lunchReply = "午餐可以在市政厅广场附近品尝当地菜。";
		const walking = "午餐后请从这些备选路线中推荐一条。";
		const walkingReply = "午餐后建议沿博物馆街步行。";
		const routes = Array.from(
			{ length: 1_650 },
			(_, i) => `备选路线 ${i + 1}：从市政厅经博物馆街步行到老城，预计用时 ${20 + (i % 60)} 分钟。`,
		).join("\n");
		const updatedDigest = `## Goal\n${digest}，已推荐市政厅广场午餐。`;
		const destination = `目的地是${goal}。`;
		const order: string[] = [];
		const gateway = await codexGateway(
			t,
			({ body }, index) => {
				const input = (body.input as ObjectFrame[]).map(item => `${item.role}:${content(item)}`).join("\n");
				if (!conversation(body)) {
					if (input.includes(lunchReply) && !input.includes(recall)) {
						order.push("主模型交接");
						return answer(
							input.includes(digest) && input.includes(walkingReply) ? updatedDigest : "未找到目的地。",
							index,
						);
					}
					return answer("旅行规划", index);
				}
				order.push("对话");
				if (input.includes(recall)) {
					followups.push(JSON.stringify(body.input));
					if (followups.length === 1) return unavailable(index);
					return answer(input.includes(updatedDigest) ? destination : "缺少目的地", index);
				}
				if (input.includes(walking)) {
					if (!input.includes(lunchReply) || !input.includes(digest)) return answer("缺少午餐安排", index);
					return withReasoning(textEvents(walkingReply, `resp_${index}`), index, 96_000);
				}
				if (!input.includes(lunch)) return answer("第一天游老城，第二天参观博物馆，第三天去城堡。", index);
				attempts.push(input);
				if (attempts.length <= 3) return unavailable(index);
				if (!input.includes(goal)) return answer("缺少目的地", index);
				return answer(lunchReply, index);
			},
			({ body }, index) => {
				order.push("摘要");
				const input = JSON.stringify(body.input);
				if (!input.includes(goal)) return answer("未找到目的地。", index);
				return answer(digest, index);
			},
		);
		const client = await rpc(gateway.context, launch, { env: { PI_CODEX_WEBSOCKET: "0" } });
		await prompt(t, client, "goal", `${requestText}\n${guide}`);
		await result(t, client, "goal");
		t.equal(gateway.summaries.length, 0);
		t.step("同一问题连续失败，保留目的地并且只交付一次答案");
		order.length = 0;
		await prompt(t, client, "evidence", `${lunch}\n${restaurants}`);
		await result(t, client, "evidence");
		t.equal(order, ["对话", "对话", "摘要", "对话", "对话"]);
		t.equal(attempts.length, 4);
		t.check(
			attempts[0].includes(restaurants) && attempts[0] === attempts[1],
			"首次重试不改发送内容",
			attempts.map(text => text.length),
		);
		t.check(
			attempts[2].includes(digest) && attempts[2].length < attempts[1].length,
			"再次失败后使用更短的摘要",
			order,
		);
		t.check(
			attempts[3].length < attempts[2].length && attempts[3].includes(goal),
			"继续缩小并保留目的地",
			attempts.map(text => text.length),
		);
		const branch = await command(t, client, { type: "get_branch_messages" });
		const original = branch.messages as { text: string }[];
		t.equal(original.filter(message => message.text.includes(restaurants)).length, 1);
		const delivered = client.events
			.filter(event => event.type === "message_end")
			.map(event => event.message as ObjectFrame);
		t.equal(
			delivered.filter(message => message.role === "assistant" && content(message).includes("市政厅广场")).length,
			1,
		);

		t.step("追加路线后原始历史很大，但沿用已接受的缩减副本即可继续，不提前交接");
		order.length = 0;
		await prompt(t, client, "walking", `${walking}\n${routes}`);
		await result(t, client, "walking");
		t.equal(order, ["对话"]);
		const projected = (gateway.http.at(-1)!.body.input as ObjectFrame[])
			.map(item => `${item.role}:${content(item)}`)
			.join("\n");
		t.check(
			projected.includes(attempts[3]!) && projected.includes(lunchReply) && projected.includes(routes),
			"保留恢复成功的完整输入、午餐答复和新增备选路线",
			projected.length,
		);
		t.equal((await replies(t, client)).at(-1), walkingReply);

		t.step("追问前主动交接一次，服务失败后原样重试，不重复提交追问或交付答案");
		order.length = 0;
		await prompt(t, client, "recall", recall);
		await result(t, client, "recall");
		t.equal(order, ["主模型交接", "对话", "对话"]);
		t.equal(
			gateway.summaries.map(frame => frame.body.model),
			["digest"],
		);
		t.equal(
			followups.map(input => input.split(recall).length - 1),
			[1, 1],
		);
		t.check(followups[0] === followups[1], "重试沿用交接后的完整输入", order);
		t.equal(
			client.events.filter(event => {
				if (event.type !== "message_end") return false;
				const message = event.message as ObjectFrame;
				return message.role === "assistant" && content(message).includes(destination);
			}).length,
			1,
		);
		for (const frame of gateway.http) await checkUpload(t, frame, 22);
	}),
	test("模型窗口使用超过 80% 而上传很小时由主模型快速交接，追问仍有目的地", async (t: Context) => {
		const initialReply = "按步行距离整理好了。";
		const document = `## Goal\n${digest}`;
		const gateway = await codexGateway(t, ({ body }, index) => {
			const input = JSON.stringify(body.input);
			if (!conversation(body) && input.includes(initialReply))
				return answer(input.includes(goal) ? document : "缺少目的地", index);
			if (input.includes(recall)) return answer(input.includes(digest) ? `目的地是${goal}。` : "缺少目的地", index);
			const events = textEvents(initialReply, `resp_${index}`);
			const response = events.at(-1)!.response as ObjectFrame;
			response.usage = { input_tokens: 390_000, output_tokens: 10, total_tokens: 390_010 };
			return sse(events);
		});
		const client = await rpc(gateway.context, launch, { env: { PI_CODEX_WEBSOCKET: "0" } });
		await prompt(t, client, "goal", `${requestText}\n${guide}`);
		await result(t, client, "goal");
		await prompt(t, client, "recall", recall);
		await result(t, client, "recall");
		t.equal(gateway.summaries.length, 0);
		t.equal(
			gateway.http
				.filter(({ body }) => !conversation(body) && JSON.stringify(body.input).includes(initialReply))
				.map(frame => frame.body.model),
			["e2e-main"],
		);
		t.check(
			gateway.http.every(frame => frame.wireBytes! < 95_000),
			"并非上传超限",
			gateway.http.map(frame => frame.wireBytes),
		);
		t.check(
			client.events.some(
				event =>
					event.type === "auto_compaction_end" &&
					event.aborted === false &&
					JSON.stringify(event.result).includes(goal),
			),
			"自动压缩完成且保留目的地",
			client.events.filter(event => event.type === "auto_compaction_end"),
		);
		const followup = gateway.http.find(
			({ body }) =>
				conversation(body) &&
				(body.input as ObjectFrame[]).some(item => item.role === "user" && content(item).includes(recall)),
		);
		t.check(followup, "主模型收到追问", recall);
		const lastLine = guide.slice(guide.lastIndexOf("\n") + 1);
		const resumed = checkHandoff(t, followup, document, [requestText, lastLine], recall);
		t.equal(resumed.match(/步行线路 \d+：/g)?.length, 1);
		t.equal(resumed.includes(initialReply), false);
		t.equal((await replies(t, client)).at(-1), `目的地是${goal}。`);
	}),
];
