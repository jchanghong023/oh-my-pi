import { endpoint, send, sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import {
	answer,
	codexStartup,
	command,
	configure,
	content,
	lean,
	type ObjectFrame,
	prompt,
	provider,
	replies,
	result,
} from "./fixture";

export default [
	test("长对话自动压缩后仍能根据最初的目的地继续规划", async (t: Context) => {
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
		const attempts: string[] = [];
		const order: string[] = [];
		const summaries = provider(t, {
			path: "/v1/codex/responses",
			http(frame, index) {
				order.push("摘要");
				return answer(JSON.stringify(frame.body.input).includes(goal) ? digest : "未找到目的地。", index);
			},
		});
		// Compare the conversation Codex sees, even if a rejected append is retried as a full replay.
		const accepted = new Map<string, string>();
		function respond(body: ObjectFrame, id: string) {
			order.push("对话");
			const prefix = body.previous_response_id ? accepted.get(String(body.previous_response_id)) : "";
			const input = (body.input as ObjectFrame[]).map(item => `${item.role}:${content(item)}`).join("\n");
			const text = prefix ? `${prefix}\n${input}` : input;
			if (text.includes(recall)) {
				return textEvents(text.includes(digest) ? "你之前选定的目的地是维尔纽斯。" : "未找到目的地。", id);
			}
			const goalTurn = !text.includes(lunch);
			if (!goalTurn) {
				attempts.push(text);
				if (attempts.length <= 3) {
					return [
						{ type: "response.created", response: { id } },
						{
							type: "response.failed",
							response: { id, status: "failed", error: { code: "server_error", message: "模型服务暂不可用" } },
						},
					];
				}
			} else if (!text.includes(requestText)) {
				return textEvents(text.includes(goal) ? digest : "未找到目的地。", id);
			}
			const reply = goalTurn
				? "第一天游老城，第二天参观博物馆，第三天去城堡。"
				: "午餐可以在市政厅广场附近品尝当地菜。";
			accepted.set(id, `${text}\nassistant:${reply}`);
			const events = textEvents(reply, id);
			const inputTokens = goalTurn ? 10_000 : 82_000;
			Object.assign(events.at(-1)!.response as object, {
				usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
			});
			return events;
		}
		const remote = endpoint((socket, body, index) => send(socket, respond(body, `resp_ws_${index}`)), {
			httpResponse: (body, index) => sse(respond(body, `resp_http_${index}`)),
		});
		t.defer(() => remote.server.stop(true));
		t.defer(() =>
			t.capture(
				"主模型请求",
				JSON.stringify(
					remote.requests.map(({ body }) => {
						const input = JSON.stringify(body.input);
						return { bytes: Buffer.byteLength(input), head: input.slice(0, 180), tail: input.slice(-180) };
					}),
				),
			),
		);
		await configure(
			t,
			remote.server.url.origin,
			{
				providers: { cacheWarming: "off" },
				compaction: {
					enabled: true,
					asyncEnabled: false,
					idleEnabled: false,
					keepRecentTokens: 128,
					methodOrder: ["soft"],
				},
			},
			summaries.url,
		);
		const client = await rpc(t, [...codexStartup, ...lean, "--max-context", "98k"], {
			env: { PI_CODEX_WEBSOCKET: "1" },
		});
		t.step("长资料临时提炼后直接使用 WebSocket，无需等待正式压缩");
		await prompt(t, client, "goal", `${requestText}\n${guide}`);
		await result(t, client, "goal");
		t.equal(summaries.requests.length, 1);
		t.equal(remote.requests.length, 1);
		t.equal(remote.httpRequests.length, 0);
		t.equal(remote.upgrades[remote.requests[0].connection - 1].path, "/codex/responses");
		t.check(JSON.stringify(remote.requests[0].body.input).includes(digest), "首轮 WebSocket 请求使用资料摘要", order);
		t.check(!client.events.some(event => event.type === "auto_compaction_start"), "尚未正式压缩", order);
		t.step("同一问题连续失败后只原样重试一次、提炼一次，再本地缩小并继续回答");
		order.length = 0;
		await prompt(t, client, "evidence", `${lunch}\n${restaurants}`);
		await result(t, client, "evidence");
		t.equal(order.slice(0, 5), ["对话", "对话", "摘要", "对话", "对话"]);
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
		// The active context may already have been compacted. Check the original
		// user history and the answer actually delivered, not the replacement summary.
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
		t.step("正式压缩后仍能根据最初的目的地继续规划");
		await prompt(t, client, "finish", recall);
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
