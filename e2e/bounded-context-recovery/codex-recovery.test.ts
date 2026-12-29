import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { type Context, test } from "../helpers/suite";
import { codex } from "./codex-fixture";
import {
	answer,
	content,
	messages,
	type ObjectFrame,
	prompt,
	refusal,
	replies,
	type RequestFrame,
	result,
} from "./fixture";

const goal = "TRACE-ROUTE-VILNIUS";
const latest = "CHECK-LAST-HOP";
const temporary = `PROJECTED-${goal}`;
const formal = `CHECKPOINT-${goal}`;
const rebuild = "REVIEW-ROUTE";
const append = "SEND-ITINERARY";

function input(frame: RequestFrame) {
	return JSON.stringify(frame.body.input);
}

function summary(frame: RequestFrame, index: number, marker: string) {
	return answer(input(frame).includes(goal) ? marker : "MISSING-GOAL", index);
}

interface Run {
	client: { readonly events: ObjectFrame[]; send(frame: ObjectFrame): Promise<ObjectFrame> };
	requests: RequestFrame[];
	order: string[];
}

async function turn(t: Context, run: Run, id: string, text = id) {
	await prompt(t, run.client, id, text);
	await result(t, run.client, id);
}

function checkRebuild(t: Context, { requests }: Run, checkpoint: string, requirement: string) {
	const rebuilt = requests.at(-1)!;
	t.check(rebuilt.connection !== requests[0]!.connection, "断线后使用新连接", rebuilt.connection);
	t.equal(rebuilt.body.previous_response_id, undefined);
	const history = input(rebuilt);
	t.check(
		history.includes(checkpoint) && history.includes(requirement) && rebuilt.bodyBytes <= 100_000,
		`新连接携带 ${checkpoint} 与 ${requirement}，全量重建符合预算`,
		rebuilt.bodyBytes,
	);
}

async function incremental(t: Context, run: Run, requirement: string) {
	const { requests, order } = run;
	const previous = requests.at(-1)!;
	const id = `resp_${requests.length}`;
	const before = order.length;
	await turn(t, run, requirement);
	t.equal(order.slice(before), ["ws"]);
	const delta = requests.at(-1)!;
	t.equal(delta.connection, previous.connection);
	t.equal(delta.body.previous_response_id, id);
	const added = input(delta);
	t.check(
		added.includes(requirement) &&
			![goal, latest, rebuild].some(marker => marker !== requirement && added.includes(marker)),
		`只追加 ${requirement}，不重发旧任务`,
		delta.bodyBytes,
	);
}

function resumed(frame: RequestFrame, index: number) {
	const text = input(frame);
	const reply = text.includes(append)
		? "ITINERARY-DELIVERED"
		: text.includes(rebuild) && (text.includes(formal) || frame.body.previous_response_id)
			? "ROUTE-REVIEWED"
			: text.includes(temporary) && text.includes(latest)
				? "HOP-CHECKED"
				: "MISSING-CONTEXT";
	return textEvents(reply, `resp_${index}`);
}

export default [
	test("Codex 压缩增量断线后全量超限，临时摘要仍走 HTTP，自动正式压缩后恢复 WebSocket 增量", async (t: Context) => {
		const evidence = `HOP-LOG ${" telemetry".repeat(12_000)} END-HOP-LOG`;
		const review = "CONFIRM-HOP-COUNT";
		let thresholdSent = false;
		const run = await codex(t, {
			autoCompact: true,
			ws(frame, index) {
				if (index === 1) return textEvents("GOAL-ACCEPTED", "resp_1");
				if (index === 2) return textEvents("LOG-ACCEPTED", "resp_2");
				if (index === 3) return 1011;
				return resumed(frame, index);
			},
			digest: (frame, index) => summary(frame, index, thresholdSent ? formal : temporary),
			http(frame, index) {
				const text = input(frame);
				const items = frame.body.input as { content?: { text?: string }[] }[];
				const request = items.at(-1)?.content?.at(-1)?.text;
				if (request === latest && text.includes(temporary)) return answer("HOP-CHECKED", index);
				if (request === review && text.includes(temporary) && text.includes("HOP-CHECKED")) {
					const events = textEvents("COUNT-CONFIRMED", `resp_${index}`);
					Object.assign(events.at(-1)!.response as object, {
						usage: { input_tokens: 190_000, output_tokens: 10, total_tokens: 190_010 },
					});
					thresholdSent = true;
					return sse(events);
				}
				return thresholdSent ? summary(frame, index, formal) : answer("MISSING-CONTEXT", index);
			},
		});
		const { client, requests, summaries, order } = run;
		await turn(t, run, "goal", `${goal} ${" baseline".repeat(500)}`);
		await turn(t, run, "logs", evidence);
		t.equal(order, ["ws", "ws"]);
		const delta = requests[1]!;
		t.equal(delta.connection, requests[0]!.connection);
		t.equal(delta.body.previous_response_id, "resp_1");
		t.check(
			delta.bodyBytes > 100_000 &&
				delta.wireBytes! > 0 &&
				delta.wireBytes! < 100_000 &&
				input(delta).includes(evidence),
			"超十万字节增量完整送达，压缩后的实际传输量符合预算",
			[delta.bodyBytes, delta.wireBytes],
		);
		await turn(t, run, latest);
		t.equal(order, ["ws", "ws", "ws", "digest", "http"]);
		const failed = requests[2]!;
		t.equal(failed.connection, delta.connection);
		t.equal(failed.body.previous_response_id, "resp_2");
		t.check(failed.bodyBytes < 100_000 && input(failed).includes(latest), "断线发生在小增量", failed.bodyBytes);
		const source = input(summaries[0]!);
		t.check(source.includes(goal) && source.includes(evidence), "提炼已接受的完整历史", summaries[0]!.bodyBytes);
		t.equal(await replies(t, client), ["GOAL-ACCEPTED", "LOG-ACCEPTED", "HOP-CHECKED"]);
		t.equal(
			client.events.some(event => event.type === "auto_compaction_start"),
			false,
		);
		await turn(t, run, review);
		t.equal(order[5], "http");
		t.check(thresholdSent, "临时摘要沿用 HTTP，携带已完成进度并收到达到阈值的回复", order);
		await t.wait(() => client.events.some(event => event.type === "auto_compaction_end"), "阈值自动压缩结束");
		t.equal(
			client.events.filter(event => event.type === "auto_compaction_start").map(event => event.reason),
			["threshold"],
		);
		const finished = client.events.filter(event => event.type === "auto_compaction_end");
		t.equal(finished.length, 1);
		t.equal(finished[0]!.aborted, false);
		t.check(JSON.stringify(finished[0]!.result ?? {}).includes(formal), "正式压缩提交了含目标的新摘要", order);
		t.check(
			order.length > 6 &&
				!order.slice(6).includes("ws") &&
				requests.slice(3).every(frame => frame.wireBytes! <= 100_000),
			"正式摘要完成前主服务只收到预算内 HTTP 请求",
			order,
		);
		const before = order.length;
		await turn(t, run, rebuild);
		t.equal(order.slice(before), ["ws"]);
		checkRebuild(t, run, formal, rebuild);
		await incremental(t, run, append);
		t.equal((await replies(t, client)).slice(-2), ["ROUTE-REVIEWED", "ITINERARY-DELIVERED"]);
	}),
	test("Codex 断线全量重放符合本地预算但网关返回 413，摘要续办后无需正式压缩即可恢复 WebSocket 增量", async (t: Context) => {
		const gateway = 55_000;
		const history = `${goal} ${" telemetry".repeat(6_000)} END-BASELINE`;
		const run = await codex(t, {
			ws(frame, index) {
				if (index === 1) return textEvents("BASELINE-ACCEPTED", "resp_1");
				if (index === 2) return 1011;
				return resumed(frame, index);
			},
			http(frame, index) {
				if (frame.wireBytes! > gateway) return refusal(413, "Request body too large");
				return answer("UNEXPECTED-HTTP", index);
			},
			digest: (frame, index) => summary(frame, index, temporary),
		});
		const { client, requests, summaries, order } = run;
		await turn(t, run, "baseline", history);
		await turn(t, run, latest);
		t.equal(order, ["ws", "ws", "http", "digest", "ws"]);
		const [first, failed, rejected, recovered] = requests;
		t.equal(failed!.connection, first!.connection);
		t.equal(failed!.body.previous_response_id, "resp_1");
		t.check(input(failed!).includes(latest) && !input(failed!).includes(goal), "仅最新增量断线", failed!.bodyBytes);
		const replay = input(rejected!);
		t.check(
			rejected!.wireBytes! > gateway &&
				rejected!.wireBytes! <= 100_000 &&
				replay.includes(history) &&
				replay.includes(latest),
			"全量重放仅超过网关实际上传限制",
			rejected!.wireBytes,
		);
		t.check(input(summaries[0]!).includes(history), "独立摘要收到被拒的旧历史", summaries[0]!.bodyBytes);
		checkRebuild(t, run, temporary, latest);
		t.check(recovered!.wireBytes! <= gateway, "缩减后符合网关限制", recovered!.wireBytes);
		t.equal(await replies(t, client), ["BASELINE-ACCEPTED", "HOP-CHECKED"]);
		await incremental(t, run, rebuild);
		await incremental(t, run, append);
		const users = (await messages(t, client)).filter(message => message.role === "user").map(content);
		t.equal(users, [history, latest, rebuild, append]);
		t.equal(
			client.events.some(event => event.type === "auto_compaction_start"),
			false,
		);
		t.equal(await replies(t, client), ["BASELINE-ACCEPTED", "HOP-CHECKED", "ROUTE-REVIEWED", "ITINERARY-DELIVERED"]);
	}),
];
