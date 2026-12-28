import { textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import {
	answer,
	command,
	configure,
	lean,
	messages,
	prompt,
	provider,
	refusal,
	replies,
	result,
	startup,
	content,
} from "./fixture";

const end = "KEEP-LATEST-INSTRUCTION";
const big = `${" telemetry".repeat(13_000)} ${end}`;
const sockets = { providers: { openaiResponsesWebsockets: true, cacheWarming: "off" } };

export default [
	test("HTTP 恰好十万字节可发送，多一个 UTF-8 字节在发送前缩减", async (t: Context) => {
		const remote = provider(t);
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--no-session"]);
		async function send(text: string, id: string) {
			await prompt(t, client, id, text);
			await result(t, client, id);
			const frame = remote.requests.at(-1);
			t.check(
				frame?.transport === "http",
				"实际通过 HTTP 上传",
				remote.requests.map(r => r.transport),
			);
			return frame;
		}
		const base = `预算：${end}`;
		const first = await send(base, "measure");
		t.equal(first.encoding, "identity");
		const exact = `${".".repeat(100_000 - first.wireBytes!)}${base}`;
		await command(t, client, { type: "new_session" });
		const atLimit = await send(exact, "exact");
		t.equal(atLimit.wireBytes, 100_000);
		t.check(JSON.stringify(atLimit.body.input).includes(exact), "刚好符合预算的正文完整保留", atLimit.bodyBytes);
		await command(t, client, { type: "new_session" });
		const original = `.${exact}`;
		const above = await send(original, "above");
		t.check(
			above.wireBytes! <= 100_000 && !JSON.stringify(above.body.input).includes(original),
			"超限原文未上传，只上传实际可容纳的缩减副本",
			above.wireBytes,
		);
		t.equal(remote.requests.length, 3);
		t.equal((await messages(t, client)).filter(message => message.role === "user").map(content), [original]);
	}),
	...[true, false].map(compressed =>
		test(`WebSocket ${compressed ? "压缩增量完整尝试" : "未压缩增量发送前缩减"}并复用已接受前缀`, async (t: Context) => {
			const digest = provider(t, { http: (_request, index) => answer("DIGEST-FOR-APPEND", index) });
			const remote = provider(t, {
				compressSocket: compressed,
				ws: (_request, index) => textEvents(`WS-ANSWER-${index}`, `resp_${index}`),
			});
			await configure(t, remote.url, sockets, digest.url);
			const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--no-session"]);
			await prompt(t, client, "prefix", "ACCEPTED-PREFIX-DO-NOT-REWRITE");
			await result(t, client, "prefix");
			await prompt(t, client, "append", big);
			await result(t, client, "append");
			t.equal(
				remote.requests.map(frame => frame.transport),
				["ws", "ws"],
			);
			const [prefix, delta] = remote.requests;
			t.equal(delta?.connection, prefix?.connection);
			t.equal(delta?.body.previous_response_id, "resp_1");
			const input = JSON.stringify(delta?.body.input);
			t.check(
				!input.includes("ACCEPTED-PREFIX-DO-NOT-REWRITE") && input.includes(end),
				"增量只包含新内容且保留末尾要求",
				input.slice(-150),
			);
			if (compressed) {
				t.check(delta!.bodyBytes > 100_000 && input.includes(big), "压缩增量未按原文误裁", delta?.bodyBytes);
				t.equal(digest.requests.length, 0);
			} else {
				t.check(
					delta!.bodyBytes <= 100_000 && !input.includes(big),
					"已知未压缩的增量原文不超限",
					delta?.bodyBytes,
				);
				t.equal(digest.requests.length, 1);
				const summaryInput = JSON.stringify(digest.requests[0]?.body.input);
				t.check(
					summaryInput.includes(end) && !summaryInput.includes("ACCEPTED-PREFIX-DO-NOT-REWRITE"),
					"独立摘要只提炼新内容",
					summaryInput.slice(-150),
				);
			}
			t.equal(await replies(t, client), ["WS-ANSWER-1", "WS-ANSWER-2"]);
			t.equal(
				(await messages(t, client))
					.filter(msg => msg.role === "user")
					.map(content)
					.at(-1),
				big,
			);
		}),
	),
	test("WebSocket 在生成前拒绝大增量，只提炼新内容后继续原任务", async (t: Context) => {
		const prefix = "PREVIOUSLY-ACCEPTED-GOAL";
		const summary = "DIGEST-OF-REJECTED-APPEND";
		const digest = provider(t, { http: (_request, index) => answer(summary, index) });
		const remote = provider(t, {
			ws(request, index) {
				if (index === 1) return textEvents("PREFIX-ACCEPTED", "resp_prefix");
				if (index === 2)
					return [
						{
							type: "error",
							status: 403,
							error: { code: "request_too_large", message: "Request body too large" },
						},
					];
				const input = JSON.stringify(request.body.input);
				return textEvents(
					input.includes(summary) && input.includes(end) ? "RESUMED-WEBSOCKET" : "MISSING-CONTEXT",
					`resp_${index}`,
				);
			},
			http(request, index) {
				const input = JSON.stringify(request.body.input);
				return input.includes(summary) && input.includes(end) && input.includes(prefix)
					? answer("RESUMED-HTTP", index)
					: refusal(400, "Replay omitted task context");
			},
		});
		await configure(t, remote.url, sockets, digest.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--no-session"]);
		await prompt(t, client, "prefix", prefix);
		await result(t, client, "prefix");
		await prompt(t, client, "rejected", big);
		await result(t, client, "rejected");
		const [first, rejected, resumed] = remote.requests;
		t.equal(remote.requests.length, 3);
		t.equal(rejected?.transport, "ws");
		t.equal(rejected?.body.previous_response_id, "resp_prefix");
		t.check(
			rejected!.bodyBytes > 100_000 && resumed!.bodyBytes < rejected!.bodyBytes,
			"远端实际拒绝了一次原始大增量，续办包更小",
			remote.requests.map(request => request.bodyBytes),
		);
		t.equal(digest.requests.length, 1);
		const summaryInput = JSON.stringify(digest.requests[0]?.body.input);
		t.check(
			summaryInput.includes(end) && !summaryInput.includes(prefix),
			"只提炼未被接受的增量",
			summaryInput.slice(-150),
		);
		if (resumed?.connection === first?.connection) t.equal(resumed?.body.previous_response_id, "resp_prefix");
		t.equal(await replies(t, client), [
			"PREFIX-ACCEPTED",
			resumed?.transport === "ws" ? "RESUMED-WEBSOCKET" : "RESUMED-HTTP",
		]);
		t.equal((await messages(t, client)).filter(msg => msg.role === "user").map(content), [prefix, big]);
	}),
	test("全量 WebSocket 超限切换 HTTP；发送副本缩减不解除，正式压缩才重新允许 WebSocket", async (t: Context) => {
		const digest = provider(t, { http: (_request, index) => answer("COMPACTED-OLDEST-GOAL", index) });
		const remote = provider(t, {
			http: (_request, index) => answer(`HTTP-${index}`, index),
			ws: (_request, index) => textEvents(`WS-${index}`, `resp_${index}`),
		});
		await configure(t, remote.url, sockets, digest.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--session-dir", `${t.dir}/sessions`]);
		await prompt(t, client, "oversized", `OLDEST-GOAL ${big}`);
		await result(t, client, "oversized");
		await prompt(t, client, "after-projection", "AFTER-TEMPORARY-PROJECTION");
		await result(t, client, "after-projection");
		t.equal(
			remote.requests.map(request => request.transport),
			["http", "http"],
		);
		t.check(
			remote.requests.every(request => request.wireBytes! <= 100_000),
			"全部 HTTP 请求正文符合上限",
			remote.requests.map(r => r.wireBytes),
		);
		const compaction = await command(t, client, { type: "compact" });
		t.check(
			JSON.stringify(compaction).includes("COMPACTED-OLDEST-GOAL"),
			"完成正式历史摘要而非只有临时投影",
			compaction,
		);
		await prompt(t, client, "after-compaction", "AFTER-FORMAL-COMPACTION");
		await result(t, client, "after-compaction");
		t.equal(remote.requests.at(-1)?.transport, "ws");
		t.check(
			JSON.stringify(remote.requests.at(-1)?.body.input).includes("COMPACTED-OLDEST-GOAL"),
			"正式摘要已进入下一次请求",
			remote.requests.at(-1)?.body.input,
		);
		await command(t, client, { type: "new_session" });
		await prompt(t, client, "new", "NEW-SESSION-WEBSOCKET");
		await result(t, client, "new");
		t.equal(remote.requests.at(-1)?.transport, "ws");
	}),
];
