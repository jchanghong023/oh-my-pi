import { textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { type Context, test } from "../helpers/suite";
import { codex } from "./codex-fixture";
import { answer, command, content, messages, type ObjectFrame, prompt, replies, result } from "./fixture";

const goal = "找出订单 ORD-721 重复扣款的原因。";
const latest = "只报告引起重复扣款的事件编号。";
const digest = "支付日志：事件 EVT-543 重复执行了扣款。";
const followUp = "这条事件应如何去重？";
const limit = 100_000;

export default ([403, 1009] as const).map(code =>
	test(`Codex WebSocket 压缩增量超过十万字节遇到 ${code}，仅摘要新增日志，${code === 403 ? "原连接续办" : "重连续办"}后恢复增量`, async (t: Context) => {
		const log = Array.from({ length: 15_000 }, (_, i) => Bun.hash(String(i)).toString(36)).join("");
		const sample = log.slice(90_000, 90_080);
		const report = `支付日志 EVT-543\n${log}\n${latest}`;
		const { client, requests, summaries, order } = await codex(t, {
			ws(frame, index) {
				if (frame.wireBytes !== undefined && frame.wireBytes > limit) {
					if (code === 1009) return 1009;
					return [
						{
							type: "error",
							status: 403,
							error: { code: "request_body_too_large", message: "Rejected by proxy" },
						},
					];
				}
				const text = index === 1 ? "请提供支付日志。" : index === 3 ? "EVT-543" : "按事件编号去重。";
				return textEvents(text, `resp_${index}`);
			},
			digest: (_frame, index) => answer(digest, index),
		});

		t.step("在 200k 窗口建立已接受的任务前缀");
		await prompt(t, client, "goal", goal);
		await result(t, client, "goal");
		const state = await command(t, client, { type: "get_state" });
		t.equal((state.contextUsage as ObjectFrame).contextWindow, 200_000);
		t.equal(order, ["ws"]);
		t.equal(await replies(t, client), ["请提供支付日志。"]);

		t.step("网关按实际压缩字节拒绝增量，独立 @compress 提炼后主模型续办");
		await prompt(t, client, "report", report);
		await result(t, client, "report");
		t.equal(order, ["ws", "ws", "digest", "ws"]);
		const [first, rejected, resumed] = requests;
		t.check(
			first.connection !== undefined && JSON.stringify(first.body.input).includes(goal),
			"首轮收到目标",
			first.connection,
		);
		t.equal(rejected.connection, first.connection);
		t.equal(rejected.body.previous_response_id, "resp_1");
		const input = JSON.stringify(rejected.body.input);
		t.check(
			input.includes(log) && input.includes(latest) && !input.includes(goal),
			"完整日志作为增量送达",
			input.slice(-150),
		);
		t.check(
			rejected.wireBytes !== undefined && rejected.wireBytes > limit && rejected.wireBytes < rejected.bodyBytes,
			"实际压缩后仍超过十万字节",
			{ wire: rejected.wireBytes, raw: rejected.bodyBytes },
		);
		const summary = summaries[0].body;
		t.equal(summary.model, "digest");
		t.equal(summary.tools ?? [], []);
		t.equal(summary.previous_response_id, undefined);
		const source = JSON.stringify(summary.input);
		t.check(
			source.includes(sample) &&
				source.includes(latest) &&
				!source.includes(goal) &&
				!source.includes("请提供支付日志。"),
			"仅摘要被拒的新增日志及要求",
			source.slice(-150),
		);

		const retry = JSON.stringify(resumed.body.input);
		if (code === 403) {
			t.equal(resumed.connection, first.connection);
			t.equal(resumed.body.previous_response_id, "resp_1");
			t.check(!retry.includes(goal), "原连接不重发已接受的目标", retry.slice(0, 150));
		} else {
			t.check(
				resumed.connection !== first.connection && resumed.connection !== undefined,
				"断线后新建连接",
				resumed.connection,
			);
			t.equal(resumed.body.previous_response_id, undefined);
			t.check(retry.includes(goal), "新连接补回原目标", retry.slice(0, 150));
		}
		t.check(
			resumed.wireBytes !== undefined && resumed.wireBytes <= limit && resumed.bodyBytes < rejected.bodyBytes,
			"缩减后主请求符合上限",
			{ wire: resumed.wireBytes, raw: resumed.bodyBytes },
		);
		t.check(
			retry.includes(digest) && retry.includes(latest) && !retry.includes(sample),
			"以摘要和最新要求续办",
			retry.slice(-300),
		);

		t.step("同一会话继续追问，只追加新问题，本地仍有完整日志及唯一主回答");
		await prompt(t, client, "follow", followUp);
		await result(t, client, "follow");
		t.equal(order, ["ws", "ws", "digest", "ws", "ws"]);
		const next = requests[3];
		t.equal(next.connection, resumed.connection);
		t.equal(next.body.previous_response_id, "resp_3");
		const delta = JSON.stringify(next.body.input);
		t.check(
			next.bodyBytes < limit &&
				delta.includes(followUp) &&
				![goal, sample, digest, latest].some(text => delta.includes(text)),
			"追问不重放历史或摘要",
			delta.slice(-300),
		);
		t.equal(await replies(t, client), ["请提供支付日志。", "EVT-543", "按事件编号去重。"]);
		t.equal((await messages(t, client)).filter(msg => msg.role === "user").map(content), [goal, report, followUp]);
	}),
);
