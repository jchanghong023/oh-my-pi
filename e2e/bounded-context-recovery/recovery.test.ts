import * as path from "node:path";
import { sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import {
	answer,
	command,
	configure,
	content,
	lean,
	messages,
	prompt,
	provider,
	refusal,
	replies,
	result,
	startup,
} from "./fixture";

const goal = "KEEP-GOAL: deliver the selected report";
const question = "Which report should be delivered, A or B?";
const choice = "选 A";
const oldLog = "OLD-LOG-THAT-MUST-BE-PRUNED line with representative synthetic diagnostics\n".repeat(450);
const latest = "KEEP-LATEST-REQUIREMENT";
const largeHistory = `ORDER-ORIGINAL-GOAL ${"old telemetry ".repeat(4_000)}`;

export default [
	test("连续拒绝后先保留长问题与选 A，再安排读取日志的摘要", async (t: Context) => {
		const options = `A: publish only the inventory. B: publish all details.${" abc".repeat(320)} ${question}`;
		const logLine = "DECISION-LOG-EVIDENCE" + " log".repeat(40);
		await Bun.write(path.join(t.cwd, "decision.log"), `${logLine}\n`.repeat(30));
		const remote = provider(t, {
			http(_request, index) {
				if (index === 1)
					return sse(toolEvents("read", JSON.stringify({ path: "decision.log" }), "resp_log", "call_log"));
				if (index === 2) return answer(options, index);
				if (index <= 6) return refusal(403, "Permission denied by model provider");
				return answer("DECISION-RECEIVED", index);
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"read",
			"--max-context",
			"30k",
			"--no-session",
		]);
		await prompt(t, client, "goal", goal);
		await result(t, client, "goal");
		await prompt(t, client, "decision", choice);
		await result(t, client, "decision");
		const input = JSON.stringify(remote.requests.at(-1)?.body.input);
		t.check(
			input.includes(goal) && input.includes(options) && input.includes(choice),
			"恢复请求同时包含原始任务、完整选项及用户决定",
			input,
		);
		t.check(
			JSON.stringify(remote.requests[2]?.body.input).includes(logLine) && !input.includes(logLine),
			"读取到的日志正文已从恢复请求中移除",
			input.length,
		);
		t.equal(await replies(t, client), [options, "DECISION-RECEIVED"]);
	}),
	test("长指令接近最小预算时，连续重试仍保留已执行写入的配对记录", async (t: Context) => {
		const instruction = `APPEND-ONCE ${" abc".repeat(305)} REPORT-RESULT`;
		const remote = provider(t, {
			http(_request, index) {
				if (index === 1)
					return sse(
						toolEvents(
							"bash",
							JSON.stringify({ command: "printf x >> effect; cat execution.log" }),
							"resp_write",
							"call_write",
						),
					);
				if (index <= 5) return refusal(403, "Permission denied by model provider");
				return answer("WRITE-REPORTED", index);
			},
		});
		await Bun.write(path.join(t.cwd, "execution.log"), " line".repeat(1500));
		await configure(t, remote.url);
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"bash",
			"--max-context",
			"30k",
			"--no-session",
		]);
		await prompt(t, client, "write", instruction);
		await result(t, client, "write");
		const input = remote.requests.at(-1)!.body.input as { type: string; call_id?: string; output?: unknown }[];
		const proof = input.find(item => item.type === "function_call_output");
		t.check(
			proof?.call_id &&
				input.some(item => item.type === "function_call" && item.call_id === proof.call_id) &&
				JSON.stringify(proof.output).includes("effect"),
			"已完成写入的目标及配对结果仍在",
			input,
		);
		const sent = JSON.stringify(input);
		t.check(sent.includes("APPEND-ONCE") && sent.includes("REPORT-RESULT"), "保留指令首尾", sent);
		t.equal(await Bun.file(path.join(t.cwd, "effect")).text(), "x");
		t.equal((await messages(t, client)).filter(msg => msg.role === "user").map(content), [instruction]);
	}),
	test("选 A 后的长分析和继续指令不会挤掉先前问题与决定", async (t: Context) => {
		const options = `A: inventory only. B: all details.${" abc".repeat(65)} ${question}`;
		const report = Array.from({ length: 26 }, (_, i) => `Route ${i}: ${i * 17} requests, ${i + 2} failures.`).join(
			" ",
		);
		const remote = provider(t, {
			http(_request, index) {
				if (index === 1) return answer(options, index);
				if (index === 2) return answer(report, index);
				if (index <= 6) return refusal(403, "Permission denied by model provider");
				return answer("REPORT-A-DELIVERED", index);
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k", "--no-session"]);
		for (const [id, text] of [
			["goal", goal],
			["decision", choice],
			["next", latest],
		] as const) {
			await prompt(t, client, id, text);
			await result(t, client, id);
		}
		const original = JSON.stringify(remote.requests[2]?.body.input);
		t.check(original.includes(report) && original.includes(latest), "提交最新指令时仍有完整分析", original);
		const input = JSON.stringify(remote.requests.at(-1)?.body.input);
		t.check(
			[goal, options, choice, latest].every(text => input.includes(text)) && !input.includes(report),
			"优先发送目标、对应问题、选择和最新指令，而非中间报告",
			input,
		);
		t.equal(await replies(t, client), [options, report, "REPORT-A-DELIVERED"]);
	}),
	test("普通 403 超过原重试次数仍分级缩减，保留任务与问答并只交付一次", async (t: Context) => {
		let phase: "history" | "recover" | "fail-again" = "history";
		let recoveries = 0;
		const digest = provider(t);
		const remote = provider(t, {
			http(request, index) {
				if (phase === "history") {
					if (index === 1)
						return sse(
							toolEvents(
								"bash",
								JSON.stringify({ command: "printf x >> effect; cat original-log.txt" }),
								"resp_read_log",
								"call_read_log",
							),
						);
					return answer(index === 2 ? "LOG-REVIEWED" : question, index);
				}
				if (phase === "fail-again") return refusal(403, "Permission denied by model provider");
				if (++recoveries <= 4) return refusal(403, "Permission denied by model provider");
				const input = JSON.stringify(request.body.input);
				return input.includes(goal) &&
					input.includes(question) &&
					input.includes(choice) &&
					!input.includes("OLD-LOG-THAT-MUST-BE-PRUNED")
					? answer("REPORT-A-DELIVERED", index)
					: refusal(422, "Task context missing");
			},
		});
		await configure(t, remote.url, {}, digest.url);
		await Bun.write(path.join(t.cwd, "original-log.txt"), oldLog);
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"bash",
			"--max-context",
			"200k",
			"--no-session",
		]);
		await prompt(t, client, "goal", goal);
		await result(t, client, "goal");
		const recordedLog = (await messages(t, client)).find(msg => msg.role === "toolResult");
		t.check(
			recordedLog &&
				content(recordedLog).includes("OLD-LOG-THAT-MUST-BE-PRUNED") &&
				content(recordedLog).length > 20_000,
			"恢复前本地已有大工具日志",
			recordedLog && content(recordedLog).length,
		);
		await prompt(t, client, "review-log", "Ask which report to deliver.");
		await result(t, client, "review-log");
		phase = "recover";
		const initialCount = remote.requests.length;
		await prompt(t, client, "decision", choice);
		await result(t, client, "decision");
		const attempts = remote.requests.slice(initialCount);
		t.equal(attempts.length, 5);
		const requestSizes = attempts.map(request => request.bodyBytes);
		const recovered = attempts.at(-1)!.body.input as { type?: string; call_id?: string; output?: unknown }[];
		const logResult = recovered.find(item => item.type === "function_call_output");
		t.equal(await Bun.file(path.join(t.cwd, "effect")).text(), "x");
		t.check(
			logResult?.call_id &&
				recovered.some(item => item.type === "function_call" && item.call_id === logResult.call_id) &&
				JSON.stringify(logResult.output).includes("effect") &&
				JSON.stringify(logResult.output).includes("original-log.txt"),
			"大日志裁剪后保留已执行命令的目标及配对结果",
			logResult,
		);
		t.check(
			requestSizes[0]! > requestSizes.at(-1)! &&
				attempts
					.slice(1)
					.every(request => Number(request.body.max_output_tokens) <= Number(attempts[0]?.body.max_output_tokens)),
			"恢复请求小于原始请求且未放大输出配额",
			requestSizes,
		);
		const retries = client.events.filter(event => event.type === "auto_retry_start");
		t.check(
			retries.length >= 4 && retries.every(event => Number(event.delayMs) > 0),
			"用户收到带等待时间的重试事件",
			retries,
		);
		t.equal(digest.requests.length, 0);
		t.equal(
			(await replies(t, client)).filter(text => text === "REPORT-A-DELIVERED"),
			["REPORT-A-DELIVERED"],
		);
		const transcript = await messages(t, client);
		t.equal(transcript.filter(msg => msg.role === "user").map(content), [
			goal,
			"Ask which report to deliver.",
			choice,
		]);
		t.equal(transcript.filter(msg => msg.role === "toolResult").map(content), [content(recordedLog)]);
		phase = "fail-again";
		const nextStart = remote.requests.length;
		await prompt(t, client, "next-round", "NEXT-ROUND");
		await t.wait(
			() => client.events.filter(event => event.type === "auto_retry_start").length > retries.length,
			"下一轮首级等待",
		);
		const restart = client.events.filter(event => event.type === "auto_retry_start")[retries.length];
		t.equal(restart?.attempt, retries[0]?.attempt);
		const followUp = JSON.stringify(remote.requests[nextStart]?.body.input);
		t.check(
			followUp.includes("NEXT-ROUND") && !followUp.includes("OLD-LOG-THAT-MUST-BE-PRUNED"),
			"继续工作时不复活旧的大包",
			followUp.length,
		);
		await command(t, client, { type: "abort" });
		await result(t, client, "next-round", ["aborted", "error"]);
	}),
	...(
		[
			[413, true],
			[413, false],
			[403, true],
		] as const
	).map(([status, summaryWorks]) =>
		test(`HTTP ${status} 大小拒绝后独立摘要${summaryWorks ? "仅提供摘要，再由主模型作答" : "报错立刻裁剪，不等待另一份摘要"}`, async (t: Context) => {
			const digest = provider(t, {
				http: (_request, index) =>
					summaryWorks ? answer("DIGEST-OF-OLD-LOG-ONLY", index) : refusal(400, "Summary unavailable"),
			});
			const remote = provider(t, {
				http(request, index) {
					if (index === 1) return answer("HISTORY-ACKNOWLEDGED", index);
					if (index === 2) return refusal(status, "Request body too large");
					const input = JSON.stringify(request.body.input);
					if (request.bodyBytes > 55_000 || !input.includes(latest)) return refusal(413, "Request body too large");
					return answer("MAIN-MODEL-FINAL", index);
				},
			});
			await configure(t, remote.url, {}, digest.url);
			const client = await rpc(t, [...startup, ...lean, "--max-context", "300k", "--no-session"]);
			await prompt(t, client, "history", largeHistory);
			await result(t, client, "history");
			await prompt(t, client, "oversized", latest);
			await result(t, client, "oversized");
			t.check(
				digest.requests.length === 1,
				"一次独立摘要调用",
				digest.requests.map(r => r.bodyBytes),
			);
			const summary = digest.requests[0]!;
			t.equal(summary.transport, "http");
			t.equal(summary.body.model, "digest");
			t.check(
				!Array.isArray(summary.body.tools) || summary.body.tools.length === 0,
				"摘要模型不能调用工具",
				summary.body.tools,
			);
			t.equal((summary.body.reasoning as { effort?: string } | undefined)?.effort, "low");
			const initial = remote.requests[1]!;
			const final = remote.requests.at(-1)!;
			t.check(
				initial.bodyBytes < 100_001 && initial.bodyBytes > final.bodyBytes && final.bodyBytes <= 55_000,
				"网关大小拒绝后只发送缩小的请求",
				remote.requests.map(request => request.bodyBytes),
			);
			t.equal(JSON.stringify(final.body.input).includes("DIGEST-OF-OLD-LOG-ONLY"), summaryWorks);
			t.equal(await replies(t, client), ["HISTORY-ACKNOWLEDGED", "MAIN-MODEL-FINAL"]);
			t.equal((await messages(t, client)).filter(msg => msg.role === "user").map(content), [largeHistory, latest]);
		}),
	),
	test("同一次派发第二次遭大小拒绝时转入等待，不连续调用摘要模型", async (t: Context) => {
		const digest = provider(t, { http: (_request, index) => answer("DIGEST-ONE-ONLY", index) });
		let declinedAt = 0;
		let resumedAt = 0;
		const remote = provider(t, {
			http(request, index) {
				if (index === 1) return answer("READY-FOR-NEXT-TURN", index);
				if (index === 2) return refusal(413, "Request body too large");
				if (index === 3) {
					declinedAt = performance.now();
					return Response.json(
						{ error: { message: "Request body too large" } },
						{ status: 413, headers: { "retry-after-ms": "600" } },
					);
				}
				resumedAt ||= performance.now();
				return JSON.stringify(request.body.input).includes(latest)
					? answer("AFTER-BOUNDED-WAIT", index)
					: refusal(400, "Latest user instruction missing");
			},
		});
		await configure(t, remote.url, {}, digest.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "300k", "--no-session"]);
		await prompt(t, client, "initial-history", largeHistory);
		await result(t, client, "initial-history");
		await prompt(t, client, "request-latest", latest);
		await result(t, client, "request-latest");
		t.equal(remote.requests.length, 4);
		t.equal(digest.requests.length, 1);
		const retries = client.events.filter(event => event.type === "auto_retry_start");
		t.check(
			retries.length === 1 && Number(retries[0]!.delayMs) >= 600 && resumedAt - declinedAt >= 600,
			"第二次拒绝进入一次可见等待，实际遵守服务端等待时间",
			{ retries, elapsed: resumedAt - declinedAt },
		);
		t.equal(await replies(t, client), ["READY-FOR-NEXT-TURN", "AFTER-BOUNDED-WAIT"]);
	}),
	test("工具已写入后模型流中断，续办保留工具配对且不再次写入", async (t: Context) => {
		const evidence = "GET /api/status";
		await Bun.write(path.join(t.cwd, "routes.txt"), `${evidence}\n${"route detail\n".repeat(600)}`);
		const remote = provider(t, {
			http(_request, index) {
				if (index === 1)
					return sse(toolEvents("read", JSON.stringify({ path: "routes.txt" }), "resp_routes", "call_routes"));
				if (index === 2)
					return sse(
						toolEvents(
							"bash",
							JSON.stringify({ command: "printf x >> effect; printf TOOL-RESULT-MARK" }),
							"resp_tool",
							"call_write",
						),
					);
				if (index === 3) return sse(textEvents("PARTIAL-OUTPUT ", "resp_incomplete").slice(0, 4));
				if (index === 4) return refusal(403, "Permission denied by model provider");
				return answer("CONTINUED-AFTER-WRITE", index);
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"bash,read",
			"--max-context",
			"200k",
			"--no-session",
		]);
		await prompt(t, client, "write", "WRITE-ONCE-THEN-CONTINUE");
		await result(t, client, "write");
		t.equal(await Bun.file(path.join(t.cwd, "effect")).text(), "x");
		t.check(
			remote.requests.length > 4,
			"中断及 403 后真实服务收到续办请求",
			remote.requests.map(r => r.bodyBytes),
		);
		for (const request of remote.requests.slice(2)) {
			const input = request.body.input as { type?: string; call_id?: string; output?: unknown }[];
			for (const marker of [evidence, "TOOL-RESULT-MARK"]) {
				const callId = input.find(
					item => item.type === "function_call_output" && JSON.stringify(item.output).includes(marker),
				)?.call_id;
				t.check(
					callId && input.some(item => item.type === "function_call" && item.call_id === callId),
					`续办保留配对的工具调用和证据 ${marker}`,
					input,
				);
			}
		}
		t.check(
			(await replies(t, client)).some(text => text.includes("CONTINUED-AFTER-WRITE")),
			"只继续尚未交付的模型回答",
			await replies(t, client),
		);
		t.equal(
			client.events.filter(event => event.type === "tool_execution_start" && event.toolName === "bash").length,
			1,
		);
	}),
	test("只有 PI 时普通供应商 403 以错误结束，不进入持续恢复", async t => {
		const remote = provider(t, { http: () => refusal(403, "Permission denied by model provider") });
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, "--pi", "--no-session"]);
		await prompt(t, client, "ordinary", "ORDINARY-PI-REQUEST");
		await result(t, client, "ordinary", "error");
		t.equal(remote.requests.length, 1);
		t.equal(
			client.events.filter(event => event.type === "auto_retry_start"),
			[],
		);
	}),
	test("本地工具失败报告 403 不触发模型错误重试", async t => {
		const remote = provider(t, {
			http(request, index) {
				if (index === 1)
					return sse(
						toolEvents(
							"bash",
							JSON.stringify({ command: "printf FIXTURE-403; exit 1" }),
							"resp_tool",
							"call_failed_tool",
						),
					);
				return JSON.stringify(request.body.input).includes("FIXTURE-403")
					? answer("TOOL-FAILURE-HANDLED", index)
					: refusal(400, "Missing tool error");
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"bash",
			"--max-context",
			"200k",
			"--no-session",
		]);
		await prompt(t, client, "tool-failure", "Handle failure of local test tool.");
		await result(t, client, "tool-failure");
		t.equal(await replies(t, client), ["TOOL-FAILURE-HANDLED"]);
		t.equal(remote.requests.length, 2);
		t.equal(
			client.events.filter(event => event.type === "auto_retry_start"),
			[],
		);
		const failures = client.events.filter(event => event.type === "tool_execution_end" && event.toolName === "bash");
		t.equal(
			failures.map(event => event.isError),
			[true],
		);
	}),
	test("固定指令已无回答空间时提示容量不足，不请求模型且界面仍可操作", async t => {
		const remote = provider(t);
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "1", "--no-session"]);
		await prompt(t, client, "no-room", "DO-NOT-SEND-OVERFULL-CONTEXT");
		await t.wait(
			() => client.events.some(event => JSON.stringify(event).includes("not enough room")),
			"报告容量不足",
		);
		t.equal(remote.requests.length, 0);
		await command(t, client, { type: "abort" });
		const state = await command(t, client, { type: "get_state" });
		t.equal(state.isStreaming, false);
		t.equal(await replies(t, client), []);
	}),
	test("显式运行时限先于供应商等待，未完成请求不能再次派发", async (t: Context) => {
		const remote = provider(t, { http: () => refusal(403, "Permission denied by model provider") });
		await configure(t, remote.url, {
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 9000, modelFallback: false },
		});
		const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--max-time", "5s", "--no-session"]);
		await prompt(t, client, "deadline", "WAIT-UNTIL-EXPLICIT-DEADLINE");
		await result(t, client, "deadline", ["aborted", "error"]);
		const retries = client.events.filter(event => event.type === "auto_retry_start");
		t.check(retries.length === 1 && Number(retries[0]!.delayMs) > 0, "期限到达前确实已进入等待", retries);
		const settled = client.events.filter(event => event.type === "auto_retry_end");
		t.check(
			settled.some(event => event.success === false && String(event.finalError).includes("--max-time")),
			"明确报告时限而非任务完成或等待耗尽",
			settled,
		);
		t.equal(remote.requests.length, 1);
		t.equal(await replies(t, client), []);
	}),
	test("重试倒计时主动停止，越过原定触发时刻后旧任务不再请求且新任务能完成", async (t: Context) => {
		const remote = provider(t, {
			http: (request, index) =>
				JSON.stringify(request.body.input).includes("NEW-INDEPENDENT-TASK")
					? answer("NEW-TASK-COMPLETED", index)
					: refusal(403, "Permission denied by model provider"),
		});
		await configure(t, remote.url, {
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 2400, modelFallback: false },
		});
		const client = await rpc(t, [...startup, ...lean, "--max-context", "200k", "--no-session"]);
		await prompt(t, client, "old", "CANCEL-THIS-OLD-TASK");
		await t.wait(() => client.events.some(event => event.type === "auto_retry_start"), "出现可取消的等待事件");
		const retry = client.events.find(event => event.type === "auto_retry_start")!;
		t.check(Number(retry.delayMs) > 0, "重试有正的等待时间", retry);
		const deadline = performance.now() + Number(retry.delayMs) + 100;
		await command(t, client, { type: "abort" });
		// The RPC may report the failed model reply as the outcome of the old prompt.
		// The stop contract is that it never completes or sends another model request.
		await result(t, client, "old", ["aborted", "error"]);
		await command(t, client, { type: "new_session" });
		await prompt(t, client, "new", "NEW-INDEPENDENT-TASK");
		await result(t, client, "new");
		await t.wait(() => performance.now() >= deadline, "跨过旧定时续跑的观察窗口", Number(retry.delayMs) + 2000);
		t.equal(remote.requests.length, 2);
		t.equal(await replies(t, client), ["NEW-TASK-COMPLETED"]);
	}),
];
