import { describe, expect, test, vi } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { OpenAICodexResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { streamBoundedRequest } from "@oh-my-pi/pi-coding-agent/session/bounded-request";
import * as compressor from "@oh-my-pi/pi-coding-agent/session/compress-role";
import { ContextLimit, kBoundedAnswerReminder } from "@oh-my-pi/pi-coding-agent/session/context-limit";
import { CostCapError, guardStreamFn } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import {
	captureFetch,
	type CapturingFetch,
	CHATGPT_BACKEND,
	createCodexTestModel,
	createCodexTestToken,
	createCompletedCodexSse,
	installCodexTestHooks,
	installScriptedWebSocket,
	nextTurn,
	replyWithAnswer,
	sseResponse,
	wsSession,
} from "../../ai/test/helpers/tai5";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { toolCall, toolResult } from "./helpers/tcodingagen25";

const model = createCodexTestModel(CHATGPT_BACKEND);
const large = " evidence".repeat(12_000);
function prompt(text: string): Context {
	return { messages: [{ role: "user", content: text, timestamp: 1 }] };
}

async function boundedSession(kit: LeanSessionKit, maxContext = 200_000, settings = Settings.isolated()) {
	settings.maxContext = maxContext;
	const session = await kit.start({ settings, model });
	const limit = new ContextLimit(maxContext);
	const send = createSettingsAwareStreamFn(settings);
	return { session, limit, send };
}

async function httpReplay(
	kit: LeanSessionKit,
	socket: OpenAICodexResponsesOptions,
	host: string,
	{ maxContext = 200_000, stateful = false, preferWebsockets = false } = {},
) {
	const { session, limit, send } = await boundedSession(kit, maxContext);
	const gateway = { ...model, baseUrl: `https://${host}-gateway.invalid/v1` };
	const fetch = captureFetch();
	const { apiKey, sessionId, providerSessionState } = socket;
	const options = stateful ? { apiKey, sessionId, providerSessionState, fetch, preferWebsockets } : { apiKey, fetch };
	const turn = (context: Context, mode?: "main" | "handoff") => {
		const fitted = mode ? limit.fit(gateway, context, {}, session.agent.tokenizer, mode) : context;
		const source = mode === "handoff" ? undefined : context.messages;
		return streamBoundedRequest(session, limit, gateway, source, fitted, options, send).result();
	};
	return { session, limit, gateway, fetch, turn };
}

function singleBoundedBody(fetch: CapturingFetch) {
	expect(fetch.requests).toHaveLength(1);
	const body = JSON.stringify(fetch.requests[0]!.body);
	expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
	return body;
}

describe("bounded conversation transport", () => {
	installCodexTestHooks();

	test("reuses an accepted reduction only while the original history remains an unchanged prefix", () => {
		const limit = new ContextLimit(8_000);
		const tokenizer = new Tokenizer(model);
		const source = prompt("Deploy to staging").messages;
		limit.stageRequest(source, prompt("Staging summary").messages);
		limit.accept();
		const followUp = prompt("Continue").messages;
		const fit = (messages: Context["messages"]) => limit.fit(model, { messages }, {}, tokenizer, "main").messages;
		expect(fit([...structuredClone(source), ...followUp])).toEqual([
			...prompt("Staging summary").messages,
			...followUp,
		]);

		const rewritten = [...prompt("Cancel deployment").messages, ...followUp];
		expect(fit(rewritten)).toEqual(rewritten);
		expect(fit(source)).toEqual(source);
	});

	test("expires the continuation reminder in the loop's own copy without losing the accepted reduction", () => {
		const limit = new ContextLimit(8_000);
		const tokenizer = new Tokenizer(model);
		const source = prompt("Deploy to staging").messages;
		const digest = prompt("Staging summary").messages;
		const reminder = {
			role: "developer" as const,
			content: "Continue the interrupted answer.",
			timestamp: 2,
			[kBoundedAnswerReminder]: true,
		};
		limit.stageRequest(source, digest);
		limit.accept();
		const fit = (messages: Context["messages"]) => limit.fit(model, { messages }, {}, tokenizer, "main").messages;
		expect(fit([...source, reminder])).toEqual([...digest, reminder]);

		const finished = createAssistantMessage("Deployment complete.");
		const followUp = prompt("What time is it?").messages;
		const loopCopy = [...source, reminder, finished, ...followUp];
		expect(fit([...source, reminder, finished])).toEqual([...digest, finished]);
		expect(fit([...source, reminder, ...followUp])).toEqual([...digest, ...followUp]);
		expect(fit(loopCopy)).toEqual([...digest, finished, ...followUp]);
		expect(loopCopy).toContain(reminder);
	});

	test("keeps complete tool exchanges but drops mismatched results and oversized logs during recovery", () => {
		const limit = new ContextLimit(4_096);
		const call = toolCall("save", "write", { path: "notes.txt" });
		const result = toolResult("save", "write", "saved");
		const context: Context = {
			messages: [
				...prompt("Keep the saved notes.").messages,
				toolCall("inspect", "read", { path: "log.txt" }),
				toolResult("inspect", "read", large),
				call,
				result,
				toolCall("pending", "read", { path: "other.txt" }),
				toolResult("unrelated", "read", "wrong file"),
			],
		};
		const fitted = limit.fit(model, context, {}, new Tokenizer(model), "main");
		const exchanges = fitted.messages.filter(m => m.role === "assistant" || m.role === "toolResult");
		expect(exchanges).toEqual([
			expect.objectContaining({
				role: "assistant",
				content: [expect.objectContaining({ type: "toolCall", id: "inspect", name: "read" })],
			}),
			expect.objectContaining({
				role: "toolResult",
				toolCallId: "inspect",
				toolName: "read",
				content: [{ type: "text", text: expect.stringContaining("log.txt") }],
			}),
			call,
			result,
		]);
		expect(JSON.stringify(exchanges)).not.toContain(large);
	});

	test("keeps the latest decision and its question before older replies during recovery", () => {
		const limit = new ContextLimit(4_096);
		limit.failures = 8;
		const goal = prompt("Inventory public routes.").messages[0]!;
		const olderReply = createAssistantMessage(" old".repeat(350));
		const olderFollowUp = prompt("Continue investigating.").messages[0]!;
		const question = createAssistantMessage(`${" evidence".repeat(115)}\nShould we keep route A or B?`);
		const decision = prompt("选 A").messages[0]!;
		const context = {
			messages: [
				goal,
				olderReply,
				olderFollowUp,
				toolCall("inspect", "read", { path: "log.txt" }),
				toolResult("inspect", "read", large),
				question,
				decision,
			],
		};

		const fitted = limit.fit(model, context, {}, new Tokenizer(model), "main");
		expect(fitted.messages).toContain(goal);
		expect(fitted.messages).toContain(question);
		expect(fitted.messages).toContain(decision);
		expect(fitted.messages).not.toContain(olderReply);
		expect(fitted.messages.some(message => message.role === "toolResult")).toBe(false);
	});

	test("shares a small window between the original goal and latest instruction without editing local history", () => {
		const messages = [
			...prompt(`Goal: audit ${large} read only`).messages,
			...prompt(`Now: compare ${large} report here`).messages,
		];
		const original = structuredClone(messages);
		const fitted = new ContextLimit(4_096).fit(model, { messages }, {}, new Tokenizer(model), "main");
		expect(fitted.messages.filter(m => m.role === "user").map(m => m.content)).toEqual([
			expect.stringMatching(/^Goal: audit[\s\S]*read only$/),
			expect.stringMatching(/^Now: compare[\s\S]*report here$/),
		]);
		expect(messages).toEqual(original);
	});

	test("retries the locally fitted Codex upload with its original reply budget", async () => {
		await using kit = new LeanSessionKit();
		const { session, limit, send } = await boundedSession(kit, 60_000);
		using socket = wsSession("fitted-budget");
		const gateway = { ...model, baseUrl: "https://retry-budget.invalid/v1" };
		const context = prompt(`Check ${large} for anomalies`);
		const fetch = captureFetch(() => new Response("Unavailable", { status: 503 }));
		const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue("No anomalies found.");
		const budgets: number[] = [];
		for (limit.failures = 0; limit.failures < 2; limit.failures++) {
			const options: SimpleStreamOptions = { apiKey: socket.apiKey, fetch, preferWebsockets: false };
			const fitted = limit.fit(gateway, context, options, session.agent.tokenizer, "main");
			const stream = streamBoundedRequest(session, limit, gateway, context.messages, fitted, options, send);
			const result = await stream.result();
			expect(result.stopReason).toBe("error");
			budgets.push(options.maxTokens!);
		}
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(fetch.requests).toHaveLength(2);
		const first = fetch.requests[0]!.body;
		expect(JSON.stringify(first.input)).toContain("No anomalies found.");
		expect(fetch.requests[1]!.body.input).toEqual(first.input);
		for (const request of fetch.requests) expect(request.body).not.toHaveProperty("max_output_tokens");
		expect(budgets[1]).toBe(budgets[0]);
	});

	test.each([false, true])(
		"progressively shrinks rejected Codex images without a size hint (append: %s)",
		async incremental => {
			await using kit = new LeanSessionKit();
			const { session, limit, send } = await boundedSession(kit);
			using socket = wsSession("image-retry");
			const codex = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"] });
			const pixels = new Uint8Array(128 * 128 * 3);
			let seed = 7;
			for (let i = 0; i < pixels.length; i++) {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				pixels[i] = seed >>> 24;
			}
			const data = encodeRawPng(pixels, 128, 128, 3, 0).toBase64();
			const text = "Identify the color in the center.";
			const context: Context = {
				messages: [
					...prompt("Keep the earlier comparison").messages,
					createAssistantMessage("Ready."),
					{
						role: "user",
						timestamp: 2,
						content: [
							{ type: "text", text },
							{ type: "image", data, mimeType: "image/png" },
						],
					},
				],
			};
			const original = structuredClone(context);
			const fetch = captureFetch(() => new Response("Unavailable", { status: 503 }));
			const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue(undefined);
			let previous = data.length;
			for (limit.failures = 2; limit.failures <= 3; limit.failures++) {
				limit.incremental = incremental;
				const options = { apiKey: socket.apiKey, fetch, preferWebsockets: false };
				const fitted = limit.fit(codex, context, options, session.agent.tokenizer, "main");
				await streamBoundedRequest(session, limit, codex, context.messages, fitted, options, send).result();
				const input = JSON.stringify(fetch.requests.at(-1)!.body.input);
				expect(input).toContain(text);
				const encoded = /base64,([^"]+)/.exec(input)![1]!;
				expect(encoded.length).toBeLessThan(previous);
				expect((await new Bun.Image(Buffer.from(encoded, "base64")).metadata()).width).toBeGreaterThan(0);
				previous = encoded.length;
			}
			expect(summarize).not.toHaveBeenCalled();
			expect(context).toEqual(original);
		},
	);

	test.each([false, true])(
		"fits locally when a smaller Codex digest costs more tokens (append: %s)",
		async incremental => {
			await using kit = new LeanSessionKit();
			using socket = wsSession("dense-digest");
			const { session, limit, turn, fetch } = await httpReplay(kit, socket, "dense");
			// Bun tests normally estimate by bytes/4, which cannot distinguish a
			// smaller, token-denser response. Count the actual Codex text instead.
			const tokenizer = session.agent.tokenizer;
			const estimate = tokenizer.countMessage.bind(tokenizer);
			vi.spyOn(tokenizer, "countMessage").mockImplementation((message, options) =>
				message.role === "user"
					? tokenizer.countTokens(textContent(message.content), "strict")
					: estimate(message, options),
			);
			const evidence = " evidence".repeat(4000);
			const context = prompt(`Inspect ${evidence} for errors`);
			const dense = "A4-f9:73!".repeat(1600);
			const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue(dense);
			limit.failures = 2;
			limit.incremental = incremental;
			expect((await turn(context, "main")).stopReason).toBe("stop");
			const body = singleBoundedBody(fetch);
			expect(body).toContain("Inspect");
			expect(body).toContain("for errors");
			expect(body).not.toContain(evidence);
			expect(body).not.toContain(dense);
			expect(summarize).toHaveBeenCalledTimes(1);
		},
	);

	test("reduces only an oversized append, keeps its socket, and reuses that exact prefix", async () => {
		await using kit = new LeanSessionKit();
		const { session, limit, send } = await boundedSession(kit);
		const ws = installScriptedWebSocket(undefined, {
			onConnect(connection) {
				connection.handshakeHeaders = { "sec-websocket-extensions": "" };
			},
		});
		using socket = wsSession("bounded-append");
		const { apiKey, sessionId, providerSessionState, fetch } = socket;
		const options = { apiKey, sessionId, providerSessionState, fetch };
		const turn = async (context: Context) => {
			const fitted = limit.fit(model, context, {}, session.agent.tokenizer, "main");
			const result = await streamBoundedRequest(
				session,
				limit,
				model,
				context.messages,
				fitted,
				options,
				send,
			).result();
			expect(result.stopReason).toBe("stop");
			limit.accept();
			return result;
		};
		const first = prompt("First question");
		const second = nextTurn(first, await turn(first), `Start ${large} End`);
		await turn(nextTurn(second, await turn(second), "Continue"));
		expect(ws.sockets).toHaveLength(1);
		expect(ws.requests.map(r => r.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		expect(JSON.stringify(ws.requests[1])).toContain("Start");
		expect(JSON.stringify(ws.requests[1])).toContain("End");
		const append = JSON.stringify(ws.requests[2]);
		expect(append).toContain("Continue");
		expect(append).not.toContain("evidence");
		for (const request of ws.requests)
			expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(100_000);
	});

	test.each(["accepted", "refused", "refused after creation"])(
		"a large compressed append only delegates new evidence on refusal (%s)",
		async outcome => {
			const refused = outcome !== "accepted";
			await using kit = new LeanSessionKit();
			const { session, limit, send } = await boundedSession(kit);
			const fetch = captureFetch();
			using socket = wsSession("refused-compressed-append");
			const { apiKey, sessionId, providerSessionState } = socket;
			const options = { apiKey, sessionId, providerSessionState, fetch };
			const ws = installScriptedWebSocket(
				(connection, request, index) => {
					if (!refused || index !== 1) return replyWithAnswer(connection, request, index);
					if (outcome === "refused after creation") {
						connection.sendJson({ type: "response.created", response: { id: "resp_2" } });
					}
					connection.emit("close", new CloseEvent("close", { code: 1009 }));
				},
				{
					onConnect(connection) {
						connection.handshakeHeaders = { "sec-websocket-extensions": "permessage-deflate" };
					},
				},
			);
			const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue("Rollout code is SAGE-411.");
			const turn = (context: Context) =>
				streamBoundedRequest(session, limit, model, context.messages, context, options, send).result();
			const first = prompt("Existing history, not part of the delta");
			const second = nextTurn(first, await turn(first), `${large} SAGE-411 ${large}`);
			// This append is the unchanged retry. The transport must surface a refusal
			// to the turn owner before any summary or further network request.
			limit.failures = 1;
			const result = await turn(second);
			expect(result.stopReason).toBe(refused ? "error" : "stop");
			expect(summarize).not.toHaveBeenCalled();
			expect(ws.requests).toHaveLength(2);
			expect(fetch.requests).toHaveLength(0);
			expect(ws.requests[1]?.previous_response_id).toBe("resp_1");
			expect(Buffer.byteLength(JSON.stringify(ws.requests[1]))).toBeGreaterThan(100_000);
			if (!refused) return;
			limit.failures++;
			expect((await turn(second)).stopReason).toBe("stop");
			expect(summarize).toHaveBeenCalledTimes(1);
			expect(summarize.mock.calls[0]![1]).toEqual(second.messages.slice(-1));
			const retry = JSON.stringify([...ws.requests.slice(2), ...fetch.requests.map(request => request.body)]);
			expect(retry).toContain("Rollout code is SAGE-411.");
			expect(retry).not.toContain(large);
			expect(ws.requests.length + fetch.requests.length).toBe(3);
		},
	);

	test("uses WebSocket immediately after summarizing an oversized tool result, keeping the smaller result", async () => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("two-results");
		const ws = installScriptedWebSocket();
		const { turn, fetch } = await httpReplay(kit, socket, "tool-log", { stateful: true, preferWebsockets: true });
		const small = "service status healthy ".repeat(15);
		const findings = "The job failed because its certificate expired.";
		const log = `${large}${findings}${large}`;
		const first = toolCall("status", "inspect", { service: "scheduler" });
		const second = toolCall("log", "inspect", { file: "jobs.log" });
		const context = prompt("Diagnose the failed job.");
		const smallResult = toolResult("status", "inspect", small);
		const bigResult = toolResult("log", "inspect", log);
		context.messages.push({ ...first, content: [...first.content, ...second.content] }, smallResult, bigResult);
		const summarize = vi
			.spyOn(compressor, "compressMessages")
			.mockImplementation(async (_session, messages) => (messages[0] === bigResult ? findings : undefined));
		const result = await turn(context);

		expect(result.stopReason).toBe("stop");
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(fetch.requests).toHaveLength(0);
		expect(ws.requests).toHaveLength(1);
		const body = JSON.stringify(ws.requests[0]);
		expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
		expect(body).toContain(small);
		expect(body).toContain(findings);
		expect(body).not.toContain(large);
	});

	test.each([413, 403])("returns the first HTTP %i size rejection without a hidden retry", async status => {
		await using kit = new LeanSessionKit();
		const { session, limit, send } = await boundedSession(kit);
		using socket = wsSession("repeat-refusal");
		const { apiKey, sessionId, providerSessionState } = socket;
		const fetch = captureFetch(() => Response.json({ error: { code: "request_body_too_large" } }, { status }));
		const context = prompt("check the log ".repeat(3000));
		const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue("The record is missing.");
		const result = await streamBoundedRequest(
			session,
			limit,
			model,
			context.messages,
			context,
			{ apiKey, sessionId, providerSessionState, fetch, preferWebsockets: false },
			send,
		).result();
		expect(result.stopReason).toBe("error");
		expect(String(result.errorStatus ?? result.errorMessage)).toContain(String(status));
		expect(summarize).not.toHaveBeenCalled();
		expect(fetch.requests).toHaveLength(1);
	});

	test.each(["handoff", "main"] as const)(
		"retains a short decision's question after a byte refusal (%s)",
		async mode => {
			await using kit = new LeanSessionKit();
			using socket = wsSession("decision-budget");
			const { turn, fetch } = await httpReplay(kit, socket, "handoff", { maxContext: 100_000, stateful: true });
			const goal = `Inventory public routes. ${"Keep private routes out. ".repeat(30)}`;
			const question = mode === "main" ? `请选择：A 本地，${"详细说明。".repeat(24)}B 远端` : "Keep route A or B?";
			const focus = "Summarize this for handoff, focusing on health routes.";
			const log = " observed network evidence".repeat(5_000);
			const context: Context = {
				messages: [
					{ role: "user", content: goal, timestamp: 1 },
					createAssistantMessage(log),
					createAssistantMessage(question),
					{ role: "user", content: "选 A", timestamp: 2 },
					...(mode === "handoff" ? prompt(focus).messages : []),
				],
			};
			const result = await turn(context, mode);

			expect(result.stopReason).toBe("stop");
			const body = singleBoundedBody(fetch);
			for (const text of [goal, question, "选 A"]) expect(body).toContain(text);
			if (mode === "handoff") expect(body).toContain(focus);
			expect(body).not.toContain(log);
			expect(context.messages[1]).toMatchObject({ content: [{ type: "text", text: log }] });
		},
	);

	test("keeps completed work and a past decision when clipping an old instruction suffices", async () => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("past-decision");
		const { turn, fetch, limit, gateway, session } = await httpReplay(kit, socket, "decision");
		const context = prompt(`Prepare release. ${large}`);
		context.messages.push(
			toolCall("saved", "write", { path: "release.txt", content: "report" }),
			toolResult("saved", "write", "Report committed"),
			createAssistantMessage("A: private, B: public?"),
			...prompt("选 A").messages,
			createAssistantMessage("Understood."),
			...prompt("Continue.").messages,
		);
		const result = await turn(context);
		expect(result.stopReason).toBe("stop");
		limit.accept();
		const next = limit.fit(gateway, context, {}, session.agent.tokenizer, "main");
		for (const body of [JSON.stringify(fetch.requests[0]!.body), JSON.stringify(next.messages)]) {
			for (const marker of ["release.txt", "Report committed", "A: private, B: public?", "选 A", "Continue."])
				expect(body).toContain(marker);
			expect(body).not.toContain(large);
		}
	});

	test.each([false, true])(
		"fits repeated short exchanges and keeps recent progress (summary: %s)",
		async summarize => {
			await using kit = new LeanSessionKit();
			using socket = wsSession("many-short");
			const { turn, fetch } = await httpReplay(kit, socket, "short");
			const context = prompt("Prepare the reports.");
			for (let i = 0; i < 180; i++) {
				context.messages.push(
					toolCall(`write_${i}`, "write", { path: `${i}.txt`, content: " data".repeat(120) }),
					toolResult(`write_${i}`, "write", `Committed report ${i}`),
				);
			}
			if (summarize) vi.spyOn(compressor, "compressMessages").mockResolvedValue("Reports through 178 saved.");
			const result = await turn(context);
			expect(result.stopReason).toBe("stop");
			const body = singleBoundedBody(fetch);
			expect(body).toContain("Prepare the reports.");
			expect(body).toContain("Committed report 179");
			expect(body).toContain(summarize ? "Reports through 178 saved." : "Committed report 0");
		},
	);

	test.each([520, 2400])("never replays a bare task after %i parallel writes without a compressor", async count => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("parallel-writes");
		const { turn, fetch, limit, session } = await httpReplay(kit, socket, "parallel", { maxContext: 400_000 });
		const context = prompt("Write all reports, then send a status update.");
		const batch = toolCall("write_0", "write", { path: "0.txt" });
		context.messages.push(batch);
		for (let i = 1; i < count; i++)
			batch.content.push(...toolCall(`write_${i}`, "write", { path: `${i}.txt` }).content);
		for (let i = count - 1; i >= 0; i--)
			context.messages.push(toolResult(`write_${i}`, "write", i === 1 ? "Denied" : "Saved", { isError: i === 1 }));
		limit.failures = 8;
		const retry = JSON.stringify(limit.fit(model, context, {}, session.agent.tokenizer, "main").messages);
		for (const marker of ["Write all reports", "0.txt", `${count - 1}.txt`, "Denied", "Saved"])
			expect(retry).toContain(marker);
		const result = await turn(context);
		if (count === 2400) {
			expect(result.stopReason).toBe("error");
			expect(fetch.requests).toHaveLength(0);
			return;
		}
		expect(result.stopReason).toBe("stop");
		const body = JSON.stringify(fetch.requests[0]!.body);
		expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100_000);
		expect(body).toContain("Write all reports");
		expect(body).toContain("0.txt");
		expect(body).toContain("519.txt");
		expect(body).toContain("Denied");
		expect(body).toContain("Saved");
	});

	test("reports the cost stop when compression spends the remaining budget", async () => {
		await using kit = new LeanSessionKit();
		const settings = Settings.isolated({ "session.maxCost": 1 });
		const { session, limit, send } = await boundedSession(kit, 200_000, settings);
		using socket = wsSession("cost-after-compression");
		const fetch = captureFetch();
		const context = prompt(large);
		vi.spyOn(compressor, "compressMessages").mockImplementation(async () => {
			session.costGate.record(2);
			return "Summarized.";
		});
		const stream = streamBoundedRequest(
			session,
			limit,
			{ ...model, baseUrl: "https://cost-gateway.invalid/v1" },
			context.messages,
			context,
			{ apiKey: socket.apiKey, fetch },
			guardStreamFn(send, () => session.costGate),
		);
		await expect(stream.result()).rejects.toBeInstanceOf(CostCapError);
		expect(session.costCapRefusal?.spent).toBe(2);
		expect(fetch.requests).toHaveLength(0);
	});

	test.each([false, true])("keeps the latest instruction over 140 short replies (large reply: %s)", async extra => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("full-instruction");
		const { turn, fetch } = await httpReplay(kit, socket, "instruction", { stateful: true });
		const latest = `${"new requirements ".repeat(65)}Do not change production.${" example ".repeat(120)}`;
		const old = createAssistantMessage(large);
		old.content.unshift({ type: "thinking", thinking: "Earlier analysis" });
		const context = prompt("Review the deployment.");
		context.messages.push(
			...(extra ? [old] : []),
			...Array.from({ length: 140 }, () => createAssistantMessage(" old".repeat(200))),
			...prompt(latest).messages,
		);
		const result = await turn(context);
		expect(result.stopReason).toBe("stop");
		const body = singleBoundedBody(fetch);
		expect(body).toContain(latest);
		expect(body).toContain("Review the deployment.");
		expect(body).not.toContain(large);
		if (extra) expect(old.content[1]).toEqual({ type: "text", text: large });
	});

	test.each([false, true])(
		"retains completed writes without resending large inputs (summary: %s)",
		async summarize => {
			await using kit = new LeanSessionKit();
			using socket = wsSession("completed-writes");
			const { turn, fetch, limit, gateway, session } = await httpReplay(kit, socket, "write", { stateful: true });
			const context = prompt("Write both files, then report their status.");
			const first = toolCall("call_a", "write", { path: "a.txt", content: large });
			const second = toolCall("call_b", "write", { path: "b.txt", content: large });
			context.messages.push(
				{ ...first, content: [...first.content, ...second.content] },
				toolResult("call_b", "write", "Permission denied", { isError: true }),
				toolResult("call_a", "write", "Write committed"),
			);
			const original = structuredClone(context.messages);
			const digest = "Saved the release checklist.";
			if (summarize) vi.spyOn(compressor, "compressMessages").mockResolvedValue(digest);
			const result = await turn(context);
			expect(result.stopReason).toBe("stop");
			const body = singleBoundedBody(fetch);
			expect(body).not.toContain(large);
			expect(body.includes(digest)).toBe(summarize);
			for (const id of ["call_a", "call_b"]) {
				expect(fetch.requests[0]!.body.input).toContainEqual(
					expect.objectContaining({ type: "function_call", call_id: id }),
				);
				expect(fetch.requests[0]!.body.input).toContainEqual(
					expect.objectContaining({ type: "function_call_output", call_id: id }),
				);
			}
			limit.accept();
			const followUp = { messages: [...context.messages, result, ...prompt("Continue").messages] };
			const sent = limit.fit(gateway, followUp, {}, session.agent.tokenizer, "main").messages;
			expect(JSON.stringify(sent)).not.toContain(large);
			const results = sent.filter(message => message.role === "toolResult");
			expect(results).toMatchObject([
				{ toolCallId: "call_b", isError: true },
				{ toolCallId: "call_a", isError: false },
			]);
			expect(JSON.stringify(results[0]?.content)).toContain("b.txt");
			expect(JSON.stringify(results[0]?.content)).toContain("Permission denied");
			expect(JSON.stringify(results[1]?.content)).toContain("a.txt");
			expect(JSON.stringify(results[1]?.content)).toContain("Write committed");
			expect(context.messages).toEqual(original);
		},
	);

	test("a post-send Codex socket failure spends the unchanged retry on HTTP before shrinking", async () => {
		await using kit = new LeanSessionKit();
		const gateway = { ...model, baseUrl: "https://socket-recovery.invalid/v1" };
		kit.authStorage.keys.setRuntime(gateway.provider, createCodexTestToken());
		const settings = Settings.isolated({
			"providers.openaiWebsockets": "on",
			"compaction.enabled": false,
			"retry.modelFallback": false,
			"retry.baseDelayMs": 1,
		});
		settings.maxContext = 98_000;
		const uploads: { transport: string; input: string }[] = [];
		installScriptedWebSocket((socket, body, index) => {
			uploads.push({ transport: "ws", input: JSON.stringify(body.input) });
			if (!index)
				socket.emit("error", new ErrorEvent("error", { message: "Invalid WebSocket frame: FIN must be set" }));
			else replyWithAnswer(socket, body, index);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.startsWith(gateway.baseUrl)) return new Response(null, { status: 404 });
				const body = JSON.parse(String(init?.body)) as { input: unknown };
				uploads.push({ transport: "http", input: JSON.stringify(body.input) });
				return uploads.length === 2
					? Response.json({ error: { message: "Service unavailable" } }, { status: 503 })
					: sseResponse(createCompletedCodexSse("Recovered"));
			}),
		);
		const session = await kit.start({
			model: gateway,
			settings,
			customSystemPrompt: "Read the report.",
			toolNames: [],
			cacheWarming: "off",
			enableIrc: false,
		});
		const log = " report evidence".repeat(1_500);
		await session.prompt(`Review the report. ${log} Give the verdict.`);
		await session.waitForIdle();
		expect(uploads.map(item => item.transport).slice(0, 2)).toEqual(["ws", "http"]);
		expect(uploads).toHaveLength(3);
		expect(uploads[0]!.input).toContain(log);
		expect(uploads[1]!.input).toBe(uploads[0]!.input);
		expect(uploads[2]!.input).not.toContain(log);
		expect(uploads[2]!.input).toContain("Give the verdict.");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});
	test("an oversized replay uses HTTP for that body only, without waiting for compaction", async () => {
		await using kit = new LeanSessionKit();
		const { session, limit, send } = await boundedSession(kit);
		const ws = installScriptedWebSocket();
		const fetch = captureFetch();
		using socket = wsSession("bounded-full");
		const { apiKey, sessionId, providerSessionState } = socket;
		const beforePromptDispatch = vi.fn();
		const options = { apiKey, sessionId, providerSessionState, fetch, beforePromptDispatch };
		const turn = (context: Context) =>
			streamBoundedRequest(session, limit, model, context.messages, context, options, send).result();
		expect((await turn(prompt(large))).stopReason).toBe("stop");
		expect(fetch.requests).toHaveLength(1);
		expect(ws.requests).toHaveLength(0);
		expect((await turn(prompt("Shorter request"))).stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(1);
		limit.clearHistory();
		expect((await turn(prompt("Shorter branch"))).stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(2);
		expect((await turn(prompt(large))).stopReason).toBe("stop");
		expect(beforePromptDispatch).toHaveBeenCalledTimes(4);
		expect(fetch.requests).toHaveLength(2);
		const noise = new Uint8Array(140_000);
		let seed = 9;
		for (let i = 0; i < noise.length; i++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			noise[i] = seed >>> 24;
		}
		const rejected = await turn({ ...prompt("Question"), systemPrompt: [noise.toBase64()] });
		expect(rejected.errorMessage).toContain("100000");
		expect(beforePromptDispatch).toHaveBeenCalledTimes(4);
		expect(fetch.requests).toHaveLength(2);
		expect(ws.requests).toHaveLength(2);
	});
});
