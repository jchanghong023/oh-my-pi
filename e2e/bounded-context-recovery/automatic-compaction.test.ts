import * as fs from "node:fs/promises";
import * as path from "node:path";
import { endpoint, send, sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { answer, command, configure, content, type ObjectFrame, prompt, provider, replies, result } from "./fixture";

const launch = ["--pi", "--max-context", "98k"];

// Synthetic opaque provider items are replayed on the wire, not read as base64 text by the model.
function opaqueBytes(length: number, seed: number) {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		bytes[i] = seed >>> 24;
	}
	return bytes.toBase64();
}

// Keep the real Codex compression policy, redirect only the final network calls to local servers.
async function codexLoopback(t: Context, socket: string, http: string, summary: string): Promise<Context> {
	const origin = "https://chatgpt.com";
	const digest = new URL(summary).origin;
	await configure(t, `${origin}/backend-api`, { providers: { cacheWarming: "off" } }, summary, "openai-codex");
	return {
		...t,
		env: {
			...t.env,
			OMP_E2E_NETWORK_ORIGINS: JSON.stringify({ [origin]: new URL(http).origin, [digest]: digest }),
			OMP_E2E_CODEX_SOCKET: socket,
		},
		cliArgs(args) {
			const [bun, ...cli] = t.cliArgs(args);
			return [bun!, "--preload", path.join(import.meta.dir, "codex-loopback.ts"), ...cli];
		},
	};
}

async function pasteReport(t: Context) {
	const marker = "FAILED order R-731";
	const rows = Array.from({ length: 1100 }, (_, i) =>
		`2026-10-12 10:30:00 checkout ${i === 550 ? marker : `OK order R-${i}`} payment status checked`.padEnd(99, "."),
	);
	const report = `${rows.join("\n")}\n`;
	// Numeric transaction IDs fit the 98k token window but still exceed 95,000 bytes after DEFLATE.
	const transactions = rows.map((row, i) => {
		if (i === 0 || i === 550 || i === rows.length - 1) return row;
		return Array.from({ length: 11 }, (_, j) => String(Bun.hash(`${i}-${j}`)))
			.join("")
			.slice(0, 202);
	});
	const dense = `${transactions.join("\n")}\n`;
	const question = "找出支付记录中失败的订单号";
	const digest = "唯一失败订单是 R-731";
	const prepare = "准备帮我核对支付记录。";
	const recover = "请核对刚才的失败订单。";
	const followup = "请再报一次订单号。";
	// A title request can carry the whole conversation and tool definitions on a separate socket.
	function reportTurn(body: ObjectFrame) {
		const last = (body.input as ObjectFrame[]).findLast(item => item.role === "user");
		const text = content(last ?? {});
		return (
			Array.isArray(body.tools) &&
			body.tools.length &&
			body.tool_choice !== "none" &&
			[prepare, question, recover, followup].some(message => text.includes(message))
		);
	}
	const summaries = provider(t, {
		path: "/v1/codex/responses",
		http({ body }, index) {
			return answer(JSON.stringify(body.input).includes(marker) ? digest : "缺少记录", index);
		},
	});
	const sent: { raw: number; wire?: number; encoding?: string }[] = [];
	const http = provider(t, {
		path: "/backend-api/codex/responses",
		http({ body, encoding, bodyBytes, wireBytes }, index) {
			if (!reportTurn(body)) return answer("支付记录", index);
			sent.push({ raw: bodyBytes, wire: wireBytes, encoding });
			return answer(JSON.stringify(body.input).includes(marker) ? "原文核对成功 R-731" : "缺少原文", index);
		},
	});
	let offline = false;
	const main: { connection: number; body: ObjectFrame; id: string }[] = [];
	const remote = endpoint(
		(socket, body, index) => {
			const id = `resp_ws_${index}`;
			if (!reportTurn(body)) {
				send(socket, textEvents("支付记录", id));
				return;
			}
			const input = JSON.stringify(body.input);
			const previous = main.at(-1);
			main.push({ connection: socket.data.id, body, id });
			const accepted =
				previous && body.previous_response_id === previous.id ? JSON.stringify(previous.body.input) : "";
			const reply = input.includes(marker)
				? "原文核对成功 R-731"
				: input.includes(digest)
					? "摘要核对成功 R-731"
					: input.includes(followup) && (accepted.includes(marker) || accepted.includes(digest))
						? "复核完成 R-731"
						: input.includes(prepare)
							? "请提供支付记录"
							: "缺少记录";
			send(socket, textEvents(reply, id));
		},
		{
			perMessageDeflate: true,
			rejectUpgrade: () => (offline ? new Response(null, { status: 503 }) : undefined),
		},
	);
	t.defer(() => {
		t.capture(
			"手动上传字节数",
			JSON.stringify({
				text: Buffer.byteLength(report),
				sent,
				requests: remote.requests.map(({ connection, body }) => ({
					connection,
					previous: body.previous_response_id,
					main: reportTurn(body),
					tail: JSON.stringify(body.input).slice(-180),
				})),
			}),
		);
		remote.server.stop(true);
	});
	const context = await codexLoopback(t, remote.server.url.origin, http.url, summaries.url);
	for (const mode of ["首条", "追加", "密集追加", "临时回退"] as const) {
		const reduce = mode === "密集追加";
		const append = mode === "追加" || reduce;
		t.step(reduce ? "压缩后仍放不下时只提炼新增附件，不试发" : `${mode}粘贴 110 KB 日志，保留原文并继续增量追问`);
		offline = mode === "临时回退";
		const before = summaries.requests.length;
		const start = main.length;
		const ui = await terminal(context, launch, { env: { PI_CODEX_WEBSOCKET: "1" } });
		await ui.wait("e2e-main", 10_000);
		if (append) {
			await submit(ui, prepare);
			await ui.wait("请提供支付记录");
		}
		await ui.type(question);
		await ui.paste(reduce ? dense : report);
		await ui.wait("Attach as a wrapped block");
		await ui.keys("enter");
		await ui.keys("enter");
		const expected = reduce ? "摘要核对成功 R-731" : "原文核对成功 R-731";
		const screen = await ui.wait(/核对成功 R-731|缺少原文|缺少记录/, 10_000);
		t.check(screen.includes(expected), expected, screen);
		if (offline) {
			t.equal(summaries.requests.length, before);
			t.equal(main.length, start);
			t.equal(sent.length, 1);
			t.equal(sent[0].encoding, "zstd");
			t.check(sent[0].raw > 100_000 && sent[0].wire! <= 100_000, "握手失败后 HTTP 无损压缩上传", sent);
			offline = false;
			await submit(ui, recover);
			await ui.wait(/请核对刚才的失败订单。[\s\S]*原文核对成功 R-731/);
		}
		await submit(ui, followup);
		await ui.wait("复核完成 R-731");
		await ui.close();
		t.equal(sent.length, mode === "临时回退" ? 1 : 0);
		t.equal(summaries.requests.length, before + Number(reduce));
		const turns = main.slice(start);
		t.equal(turns.length, append ? 3 : 2);
		const uploaded = turns.at(-2)!.body;
		if (reduce) {
			const source = JSON.stringify(summaries.requests[before].body.input);
			t.check(
				source.includes(rows[0]) && source.includes(rows.at(-1)!) && !source.includes(prepare),
				"摘要收到整份记录，不带无关历史",
				{ head: source.slice(0, 200), tail: source.slice(-200) },
			);
			t.check(JSON.stringify(uploaded.input).includes(digest), "压缩后仍超限时使用摘要", mode);
		} else {
			t.check(
				(uploaded.input as ObjectFrame[]).some(item => content(item).includes(report.trimEnd())),
				"完整日志无损送达",
				mode,
			);
			t.check(Buffer.byteLength(JSON.stringify(uploaded)) > 100_000, "超出原文上限仍无损发送", mode);
		}
		for (const [i, turn] of turns.entries()) {
			t.equal(turn.connection, turns[0].connection);
			t.equal(turn.body.previous_response_id, turns[i - 1]?.id);
			if (reduce || turn.body !== uploaded)
				t.check(Buffer.byteLength(JSON.stringify(turn.body)) <= 100_000, "不试发超限原文", i);
		}
		const last = JSON.stringify(turns.at(-1)!.body.input);
		t.check(!last.includes(digest) && !last.includes(marker), "追问不重发记录或摘要", mode);
	}
}

async function reviewAfterDisconnect(t: Context, compressed: boolean) {
	t.step(
		compressed
			? "单次断流后，Zstd 全量上传超限仍能连续审查，不回头重读"
			: "单代理连续读取需求和源码，增量连接中断后保留审查进度",
	);
	const task = "不分配子代理，统计 src 文件并实际阅读全部源码，对照需求审查退款功能。";
	const requirement = "退款金额达到 480 元即可通过";
	const rule = "export const refund = (amount: number) => amount > 480;";
	const checkout = "export const checkout = (amount: number) => preview(amount);";
	const findings = new Map([
		[rule, "退款判断用的是严格大于 480"],
		[checkout, "结算调用预览，沿用退款判断"],
	]);
	const verdict = "退款缺陷：480 元被拒绝";
	// Each file fits a single read. Only the combined history exceeds the gateway's upload budget.
	const files = [
		["requirements.md", requirement, 0],
		["src/refund.ts", rule, 580],
		["src/submit.ts", "export const submit = (amount: number) => refund(amount);", 380],
		["src/validate.ts", "export const validate = (amount: number) => amount >= 0;", 470],
		["src/preview.ts", "export const preview = (amount: number) => submit(amount);", 0],
		["src/checkout.ts", checkout, 610],
		["src/receipt.ts", "export const receipt = (amount: number) => checkout(amount);", 0],
		["src/export.ts", "export const report = (amount: number) => receipt(amount);", 0],
	] as const;
	const reads = [{ target: "src", evidence: "export.ts" }];
	for (const [name, evidence, lines] of files) {
		const rows = compressed
			? Array.from({ length: name === "requirements.md" ? 20 : lines ? 300 : 180 }, (_, i) =>
					name === "requirements.md"
						? `第 ${i + 1} 条：退款申请按订单支付时的结算规则校验。`
						: `export const route${i} = { channel: "${opaqueBytes(32, 1000 * reads.length + i)}", fee: ${i} };`,
				)
			: Array.from(
					{ length: lines },
					(_, i) => `export const fee${i} = (amount: number) => Math.round(amount * ${i + 1} / 10000);`,
				);
		rows.splice(rows.length / 2, 0, evidence);
		if (!findings.has(evidence)) findings.set(evidence, `已核实 ${name}：${evidence}`);
		await Bun.write(path.join(t.cwd, name), rows.join("\n"));
		reads.push({ target: `${name}:1-${rows.length}:raw`, evidence });
	}
	findings.set("export.ts", "src 目录包含 export.ts 等七个文件");
	const summarized: string[][] = [];
	const summaries = provider(t, {
		path: "/v1/codex/responses",
		http(frame, index) {
			const input = JSON.stringify(frame.body.input);
			const matches = [...findings].filter(([source]) => input.includes(source));
			summarized.push(matches.map(([source]) => source));
			return answer(matches.map(([, finding]) => finding).join("\n") || "未找到判断依据", index);
		},
	});
	const accepted = new Map<string, string>();
	const requested: string[] = [];
	const trace: ObjectFrame[] = [];
	const uploads: { encoding?: string; wireBytes?: number; bodyBytes: number }[] = [];
	const interruptions = compressed ? ["src/preview.ts"] : ["src/preview.ts", "src/receipt.ts"];
	const recovered: string[] = [];
	let awaitingReplay = false;
	function respond(body: ObjectFrame, id: string, ws: boolean, upload?: (typeof uploads)[number]) {
		// The terminal can fork a title request with the same conversation prefix and tools.
		const last = (body.input as ObjectFrame[]).findLast(
			item => item.role === "user" || item.type === "function_call_output",
		);
		if (
			!Array.isArray(body.tools) ||
			!body.tools.length ||
			body.tool_choice === "none" ||
			(last?.type !== "function_call_output" && !content(last ?? {}).includes(task))
		)
			return textEvents("退款代码审查", id);
		const previous = String(body.previous_response_id ?? "");
		const input = JSON.stringify(body.input);
		const history = (accepted.get(previous) ?? "") + input;
		if (!history.includes(task)) return textEvents("无审查任务", id);
		// Choose the next file from what Codex can still see, never from the server's request counter.
		const progress = reads.findIndex(({ evidence }) => {
			const digest = findings.get(evidence);
			return !history.includes(evidence) && !(digest && history.includes(digest));
		});
		if (upload) uploads.push(upload);
		trace.push({
			transport: ws ? "ws" : "http",
			previous,
			inputBytes: Buffer.byteLength(input),
			progress,
			summaries: summaries.requests.length,
			next: reads[progress]?.target,
		});
		const next = reads[progress];
		if (!next) return textEvents(verdict, id);
		const { target } = next;
		// The compressed run has only one fault. Every later upload is accepted by the gateway.
		const checkpoint = interruptions[recovered.length];
		if (awaitingReplay) {
			if (ws === compressed || previous || !checkpoint || !target.startsWith(checkpoint))
				return textEvents("审查进度丢失", id);
			recovered.push(checkpoint);
			awaitingReplay = false;
		} else if (ws && previous && checkpoint && target.startsWith(checkpoint)) {
			awaitingReplay = true;
			return;
		}
		// Two re-reads have already returned results. Record the proposed next file only in the trace.
		if (requested.length - new Set(requested).size >= 2) return textEvents("审查进度丢失", id);
		requested.push(target);
		accepted.set(id, history);
		const events = toolEvents("read", JSON.stringify({ path: target }), id, `call_read_${requested.length}`);
		const tokens = recovered.length ? 15_000 : 8_502 + progress * 10_000;
		const response = events.at(-1)!.response as ObjectFrame;
		response.usage = { input_tokens: tokens, output_tokens: 10, total_tokens: tokens + 10 };
		if (compressed && !recovered.length) {
			const item = { type: "reasoning", id: `rs_${id}`, summary: [] };
			const done = { ...item, encrypted_content: opaqueBytes(16_500, requested.length) };
			for (const event of events) if (event.output_index === 0) event.output_index = 1;
			events.splice(
				1,
				0,
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item: done },
			);
			(response.output as ObjectFrame[]).unshift(done);
			response.usage = {
				input_tokens: tokens,
				output_tokens: 2010,
				output_tokens_details: { reasoning_tokens: 2000 },
				total_tokens: tokens + 2010,
			};
		}
		return events;
	}
	const remote = endpoint(
		(socket, body, index) => {
			const events = respond(body, `resp_ws_${index}`, true);
			if (events) send(socket, events);
			else socket.terminate();
		},
		{
			rejectUpgrade: () => (compressed && awaitingReplay ? new Response(null, { status: 503 }) : undefined),
			httpResponse: (body, index) => sse(respond(body, `resp_http_${index}`, false)!),
		},
	);
	t.defer(() => {
		t.capture(
			compressed ? "Zstd 审查请求与进度" : "审查请求与进度",
			JSON.stringify({ requested, trace, summarized }),
		);
		remote.server.stop(true);
	});
	const settings = { providers: { cacheWarming: "off" } };
	let context = t;
	if (compressed) {
		const started = Date.now();
		const http = provider(t, {
			path: "/backend-api/codex/responses",
			http({ body, encoding, wireBytes, bodyBytes }, index) {
				return sse(respond(body, `resp_http_${index}`, false, { encoding, wireBytes, bodyBytes })!);
			},
		});
		context = await codexLoopback(t, remote.server.url.origin, http.url, summaries.url);
		t.defer(async () => {
			t.capture("HTTP 上传", JSON.stringify(uploads));
			const dir = path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "logs");
			const entries = await Promise.all(
				(await fs.readdir(dir))
					.filter(file => file.endsWith(".log"))
					.map(file => Bun.file(path.join(dir, file)).text()),
			);
			const reductions = entries
				.flatMap(log => log.split("\n").filter(line => line.includes("reducing after size refusal")))
				.map(line => JSON.parse(line) as { timestamp: string; bytes: number; originalBytes?: number })
				.filter(row => Date.parse(row.timestamp) >= started)
				.map(({ timestamp, bytes, originalBytes }) => ({ timestamp, bytes, originalBytes }));
			t.capture("上传缩减", JSON.stringify(reductions));
		});
	} else await configure(t, remote.server.url.origin, settings, summaries.url);
	const ui = await terminal(context, launch, { env: { PI_CODEX_WEBSOCKET: "1" } });
	await ui.wait("e2e-main", 10_000);
	await submit(ui, task);
	const screen = await ui.wait(/退款缺陷：480 元被拒绝|审查进度丢失|无审查任务/, 15_000);
	await ui.close();
	if (compressed) {
		t.check(
			uploads.some(row => row.encoding === "zstd" && row.bodyBytes > (row.wireBytes ?? Infinity)),
			"实际收到 Zstd 全量重放",
			uploads,
		);
		t.check(
			uploads.every(row => row.wireBytes !== undefined && row.wireBytes <= 100_000),
			"每次上传不超过 100000 字节",
			uploads,
		);
	}
	t.equal(recovered, interruptions);
	t.equal(trace.filter(row => row.transport === "http").length, compressed ? 1 : 0);
	t.equal(trace.at(-1)?.transport, "ws");
	t.check(!!trace.at(-1)?.previous, "重新建立增量连接", trace);
	t.equal(
		requested,
		reads.map(read => read.target),
	);
	t.check(summarized[0]?.includes(rule) && summarized[0].includes(requirement), "合并提炼旧源码与需求", summarized);
	t.equal(new Set(summarized.flat()).size, summarized.flat().length);
	if (compressed) {
		t.check((uploads[0]?.wireBytes ?? Infinity) <= 60_000, "首次全量缩减为后续审查留出空间", uploads);
		t.equal(summaries.requests.length, 1);
	} else t.equal(summaries.requests.length, 2);
	t.check(screen.includes(verdict), "只提交一次任务就得到基于需求和源码的边界缺陷", screen);
}

export default [
	test("长对话自动压缩后仍能根据最初的目的地继续规划，断流后审查源码不重复读取", async (t: Context) => {
		const goal = "维尔纽斯";
		const requestText = `我想去${goal}旅行，请先列一下三天的行程，尽量安排步行，喜欢历史建筑和博物馆。`;
		const lunch = "请补充沿途适合午餐的地方。";
		const recall = "请告诉我之前选定的目的地。";
		const digest = `旅行目的地是${goal}`;
		const ticket = "城堡门票预订编号 LT-371";
		const supplement = `请记住预订资料。\n${"城堡开放时间以当地公告为准。\n".repeat(1400)}${ticket}\n${"参观前请核对开放日期。\n".repeat(1600)}`;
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
				if (JSON.stringify(frame.body.input).includes(ticket)) return answer(ticket, index);
				return answer(JSON.stringify(frame.body.input).includes(goal) ? digest : "未找到目的地。", index);
			},
		});
		// Compare the conversation Codex sees, even if a rejected append is retried as a full replay.
		const accepted = new Map<string, string>();
		function respond(body: ObjectFrame, id: string) {
			const input = (body.input as ObjectFrame[]).map(item => `${item.role}:${content(item)}`).join("\n");
			// Native compaction can include the lunch question, but is not another conversation attempt.
			if (!Array.isArray(body.tools) || !body.tools.length || body.tool_choice === "none")
				return textEvents(input.includes(goal) ? digest : "未找到目的地。", id);
			order.push("对话");
			const prefix = body.previous_response_id ? accepted.get(String(body.previous_response_id)) : "";
			const text = prefix ? `${prefix}\n${input}` : input;
			if (text.includes(recall)) {
				accepted.set(id, text);
				if (text.includes(ticket))
					return textEvents(text.includes(goal) ? `${goal}：${ticket}` : "未找到目的地。", id);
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
			perMessageDeflate: false,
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
		const client = await rpc(t, launch, {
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
		t.step("多次小增量累计超过 1 MiB 时继续沿用同一连接，不提炼历史");
		const anchor = remote.requests.at(-1)!;
		const start = remote.requests.length;
		const count = summaries.requests.length;
		// Fixed-width blank cells keep this byte-heavy transcript below the 98k token window.
		const table = `${" ".repeat(100)}\n`.repeat(660);
		for (let i = 0; i < 16; i++) {
			const row = `行程表 ${i}\n${table}表尾 ${i}`;
			await prompt(t, client, `table-${i}`, row);
			await result(t, client, `table-${i}`);
			const frame = remote.requests[start + i];
			t.equal(frame.connection, anchor.connection);
			t.equal(frame.body.previous_response_id, `resp_ws_${start + i}`);
			t.check(
				(frame.body.input as ObjectFrame[]).some(item => content(item).includes(row)),
				"本次表格完整送达",
				i,
			);
			t.check(Buffer.byteLength(JSON.stringify(frame.body)) <= 100_000, "单次请求未超限", i);
		}
		t.check(Buffer.byteLength(table) * 16 > 1_048_576, "累计送达超过 1 MiB", table.length);
		t.equal(remote.requests.length, start + 16);
		t.equal(summaries.requests.length, count);
		t.step("未协商传输压缩时只提炼超大增量，在原连接继续追问");
		const before = remote.requests.length;
		order.length = 0;
		await prompt(t, client, "ticket", supplement);
		await result(t, client, "ticket");
		await prompt(t, client, "verify", "之前目的地的城堡门票编号是多少？");
		await result(t, client, "verify");
		t.equal(order, ["摘要", "对话", "对话"]);
		t.equal(summaries.requests.length, count + 1);
		const source = JSON.stringify(summaries.requests[count].body.input);
		t.check(source.includes(ticket) && !source.includes(goal), "摘要只收到本次新增资料", source.slice(0, 120));
		const deltas = remote.requests.slice(before);
		t.equal(
			deltas.map(({ connection }) => connection),
			[anchor.connection, anchor.connection],
		);
		t.equal(
			deltas.map(({ body }) => body.previous_response_id),
			[`resp_ws_${before}`, `resp_ws_${before + 1}`],
		);
		t.check(
			deltas.every(({ body }) => Buffer.byteLength(JSON.stringify(body)) <= 100_000),
			"未试发超限原文",
			order,
		);
		// Read the delivered reply, not the >1 MiB transcript through a single RPC response.
		const last = client.events.findLast(event => event.type === "message_end")!.message as ObjectFrame;
		t.equal(last.role, "assistant");
		t.equal(content(last), `${goal}：${ticket}`);
		await client.close();
		await reviewAfterDisconnect(t, false);
		await reviewAfterDisconnect(t, true);
	}),
	test("Codex 粘贴 110 KB 日志无损发送，仅提炼压缩后仍超限的附件，HTTP 恢复后继续增量追问", pasteReport),
];
