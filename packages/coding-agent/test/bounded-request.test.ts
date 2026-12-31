import { afterEach, describe, expect, test, vi } from "bun:test";
import { writeFile } from "node:fs/promises";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { OpenAICodexResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { resetRequestCompressionForTesting } from "@oh-my-pi/pi-ai/utils/request-compression";
import { resetDispatchOriginsForTesting } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { streamBoundedRequest } from "@oh-my-pi/pi-coding-agent/session/bounded-request";
import * as compressor from "@oh-my-pi/pi-coding-agent/session/compress-role";
import { ContextLimit, kBoundedAnswerReminder } from "@oh-my-pi/pi-coding-agent/session/context-limit";
import { CostCapError, guardStreamFn } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { endpoint } from "../../ai/test/fixtures/openai-responses-server";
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
	sseResponse,
	wsSession,
} from "../../ai/test/helpers/tai5";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { toolCall, toolResult } from "./helpers/tcodingagen25";

const model = createCodexTestModel(CHATGPT_BACKEND);
const large = " evidence".repeat(12_000);

function denseText(length: number): string {
	const noise = new Uint8Array(length);
	let seed = 9;
	for (let i = 0; i < noise.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		noise[i] = seed >>> 24;
	}
	return noise.toBase64();
}
function prompt(text: string): Context {
	return { messages: [{ role: "user", content: text, timestamp: 1 }] };
}

function recordFailures(limit: ContextLimit, count: number) {
	for (let i = 0; i < count; i++) limit.recordFailure();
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
	afterEach(resetRequestCompressionForTesting);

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

	test("ends a reduced handoff with its focus even after accepting a main-turn recovery", () => {
		const limit = new ContextLimit(8_000);
		const tokenizer = new Tokenizer(model);
		const history = prompt("Review the public routes.");
		history.messages.push(createAssistantMessage(large));
		const focus = prompt("Summarize only the confirmed routes.").messages[0]!;
		const handoff = { messages: [...history.messages, focus] };
		const expected = [history.messages[0], focus];
		expect(limit.fit(model, handoff, {}, tokenizer, "handoff").messages).toEqual(expected);
		const main = limit.fit(model, history, {}, tokenizer, "main").messages;
		expect(main.at(-1)?.role).toBe("developer");
		limit.accept();
		expect(limit.fit(model, handoff, {}, tokenizer, "handoff").messages).toEqual(expected);
		expect(limit.fit(model, history, {}, tokenizer, "main").messages).toEqual(main);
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
		recordFailures(limit, 8);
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
		for (let attempt = 0; attempt < 2; attempt++) {
			const options: SimpleStreamOptions = { apiKey: socket.apiKey, fetch, preferWebsockets: false };
			const fitted = limit.fit(gateway, context, options, session.agent.tokenizer, "main");
			const stream = streamBoundedRequest(session, limit, gateway, context.messages, fitted, options, send);
			const result = await stream.result();
			expect(result.stopReason).toBe("error");
			limit.recordFailure();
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
		"retries a bounded Codex image as text only (WebSocket preference: %s)",
		async preferWebsockets => {
			await using kit = new LeanSessionKit();
			const { session, limit, send } = await boundedSession(kit);
			using socket = wsSession("image-retry");
			const codex = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"] });
			const data = Buffer.from("corrupt image").toString("base64");
			const text = "Read the ticket number.";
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
			const ws = installScriptedWebSocket();
			for (let attempt = 0; attempt < 2; attempt++) {
				const options = { apiKey: socket.apiKey, fetch, preferWebsockets };
				const fitted = limit.fit(codex, context, options, session.agent.tokenizer, "main");
				const reply = await streamBoundedRequest(
					session,
					limit,
					codex,
					context.messages,
					fitted,
					options,
					send,
				).result();
				expect(reply.stopReason).toBe("error");
				limit.recordFailure();
			}
			expect(ws.sockets).toHaveLength(0);
			expect(fetch.requests).toHaveLength(2);
			const first = fetch.requests[0]!.body.input;
			expect(fetch.requests[1]!.body.input).toEqual(first);
			const input = JSON.stringify(first);
			expect(input).toContain(text);
			expect(input).toContain("图片文字识别失败");
			expect(input).not.toContain(data);
			expect(input).not.toContain("input_image");
			expect(summarize).not.toHaveBeenCalled();
			expect(context).toEqual(original);
		},
	);

	test.each([false, true])(
		"fits locally when a smaller Codex digest costs more tokens (stateful: %s)",
		async stateful => {
			await using kit = new LeanSessionKit();
			using socket = wsSession("dense-digest");
			const { session, limit, turn, fetch } = await httpReplay(kit, socket, "dense", { stateful });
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
			recordFailures(limit, 2);
			expect((await turn(context, "main")).stopReason).toBe("stop");
			const body = singleBoundedBody(fetch);
			expect(body).toContain("Inspect");
			expect(body).toContain("for errors");
			expect(body).not.toContain(evidence);
			expect(body).not.toContain(dense);
			expect(summarize).toHaveBeenCalledTimes(1);
		},
	);

	test("reuses the reduced history in each full HTTP request without a socket prefix", async () => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("bounded-full-history");
		const ws = installScriptedWebSocket();
		const { turn, fetch, limit } = await httpReplay(kit, socket, "history", {
			stateful: true,
			preferWebsockets: true,
		});
		const first = prompt("First question");
		const second = nextTurn(first, await turn(first, "main"), `Start ${large} End`);
		limit.accept();
		const third = nextTurn(second, await turn(second, "main"), "Continue");
		limit.accept();
		expect((await turn(third, "main")).stopReason).toBe("stop");
		expect(ws.sockets).toHaveLength(0);
		expect(fetch.requests).toHaveLength(3);
		for (const { body } of fetch.requests) {
			expect(body).not.toHaveProperty("previous_response_id");
			expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(100_000);
			expect(JSON.stringify(body.input)).toContain("First question");
		}
		const reduced = fetch.requests[1]!.body.input as unknown[];
		expect(JSON.stringify(reduced)).toContain("Start");
		expect(JSON.stringify(reduced)).toContain("End");
		expect(JSON.stringify(reduced)).not.toContain(large);
		const replay = fetch.requests[2]!.body.input as unknown[];
		expect(replay.slice(0, reduced.length)).toEqual(reduced);
		expect(JSON.stringify(replay)).toContain("Continue");
	});

	test("summarizes an oversized first input once and resends its digest in full over HTTP", async () => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("large-input");
		const ws = installScriptedWebSocket();
		const { turn, fetch, limit } = await httpReplay(kit, socket, "large-input", {
			maxContext: 98_000,
			stateful: true,
			preferWebsockets: true,
		});
		const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue("Rollout code is SAGE-411.");
		const data = denseText(96_000);
		const first = prompt(`Review the data. ${data} SAGE-411`);
		const second = nextTurn(first, await turn(first, "main"), "Continue");
		limit.accept();
		expect((await turn(second, "main")).stopReason).toBe("stop");
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(summarize.mock.calls[0]![1]).toEqual(first.messages);
		expect(ws.sockets).toHaveLength(0);
		expect(fetch.requests).toHaveLength(2);
		for (const { body } of fetch.requests) {
			expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(100_000);
			expect(body).not.toHaveProperty("previous_response_id");
			expect(JSON.stringify(body.input)).toContain("Rollout code is SAGE-411.");
			expect(JSON.stringify(body.input)).not.toContain(data);
		}
		expect(JSON.stringify(fetch.requests[1]!.body.input)).toContain("Continue");
	});

	test("keeps the smaller tool result alongside a summarized log in the full HTTP request", async () => {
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
		expect(ws.sockets).toHaveLength(0);
		const body = singleBoundedBody(fetch);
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
			const { turn, fetch, session } = await httpReplay(kit, socket, "short");
			const context = prompt("Prepare the reports.");
			context.messages.push(
				toolCall("dispatch_review", "task", { agent: "reviewer", task: "Review the reports" }),
				toolResult("dispatch_review", "task", "Reviewer assigned: agent://ReviewReports"),
			);
			for (let i = 0; i < 180; i++) {
				context.messages.push(
					toolCall(`write_${i}`, "write", { path: `${i}.txt`, content: " data".repeat(120) }),
					toolResult(`write_${i}`, "write", `Committed report ${i}`),
				);
			}
			if (!summarize) {
				const evidence = [
					...context.messages,
					toolCall("lookup", "read", { path: "log.txt" }),
					toolResult("lookup", "read", large),
				];
				const retry = new ContextLimit(200_000);
				recordFailures(retry, 8);
				const { messages } = retry.fit(model, { messages: evidence }, {}, session.agent.tokenizer, "main");
				const body = JSON.stringify(messages);
				for (const marker of ["dispatch_review", "agent://ReviewReports", "write_0", "0.txt", "Committed report 0"])
					expect(body).toContain(marker);
				expect(body).not.toContain("log.txt");
				const calls = messages.flatMap(message =>
					message.role === "assistant"
						? message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []))
						: [],
				);
				expect(messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []))).toEqual(
					calls,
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

	test("keeps the full instruction alongside completed serial writes after repeated failures", () => {
		const instruction = `Prepare reports for${" staging".repeat(150)}. Never publish drafts. Include${" metrics".repeat(150)}.`;
		const context = prompt(instruction);
		for (let i = 0; i < 20; i++) {
			context.messages.push(
				toolCall(`write_${i}`, "write", { path: `report-${i}.txt`, content: "report" }),
				toolResult(`write_${i}`, "write", `Report ${i} committed`),
			);
		}
		const limit = new ContextLimit(4_096);
		recordFailures(limit, 8);
		const { messages } = limit.fit(model, context, {}, new Tokenizer(model), "main");
		expect(messages).toContainEqual(expect.objectContaining({ role: "user", content: instruction }));
		const body = JSON.stringify(messages);
		for (let i = 0; i < 20; i++) {
			expect(body).toContain(`report-${i}.txt`);
			expect(body).toContain(`Report ${i} committed`);
		}
	});

	test("fits the goal and recent completed writes when serial receipts exceed the whole window", () => {
		const context = prompt("Prepare the reports.");
		for (let i = 0; i < 300; i++) {
			context.messages.push(
				toolCall(`write_${i}`, "write", { path: `${i}.txt`, content: "report" }),
				toolResult(`write_${i}`, "write", `Committed report ${i}`),
			);
		}
		const tokenizer = new Tokenizer(model);
		const limit = new ContextLimit(4_096);
		recordFailures(limit, 8);
		const options: SimpleStreamOptions = {};
		const { messages } = limit.fit(model, context, options, tokenizer, "main");
		expect(options.maxTokens).toBeGreaterThan(0);
		expect(tokenizer.countMessages(messages) + options.maxTokens!).toBeLessThanOrEqual(4_096);
		expect(messages).toContainEqual(context.messages[0]!);
		const body = JSON.stringify(messages);
		for (const marker of ["write_299", "299.txt", "Committed report 299"]) expect(body).toContain(marker);
		const pending = new Set<string>();
		for (const message of messages) {
			if (message.role === "assistant") {
				for (const part of message.content) if (part.type === "toolCall") pending.add(part.id);
			} else if (message.role === "toolResult") {
				expect(pending.delete(message.toolCallId)).toBe(true);
			}
		}
		expect(pending.size).toBe(0);
	});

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
		recordFailures(limit, 8);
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

	async function startRetrySession(kit: LeanSessionKit, gateway: typeof model) {
		// A previous test's origin would cause a startup HEAD to consume the first scripted reply.
		resetDispatchOriginsForTesting();
		kit.authStorage.keys.setRuntime(gateway.provider, createCodexTestToken());
		const settings = Settings.isolated({
			"providers.openaiWebsockets": "on",
			"compaction.enabled": false,
			"retry.modelFallback": false,
			"retry.baseDelayMs": 1,
		});
		settings.maxContext = 98_000;
		return kit.start({
			model: gateway,
			settings,
			customSystemPrompt: "Read the report.",
			toolNames: [],
			cacheWarming: "off",
			enableIrc: false,
		});
	}

	test.each([96_000, 101_000])("checks handoff before a %i-byte plain Codex retry", async target => {
		await using kit = new LeanSessionKit();
		const question = "Which release was approved?";
		const digest = "## Goal\nThe approved release is SAGE-411.";
		const fetch = captureFetch(({ body }, index) => {
			if (index === 0) {
				const padding = target - Buffer.byteLength(JSON.stringify(body));
				return sseResponse(createCompletedCodexSse(`SAGE-411 ${denseText(Math.floor((padding * 3) / 4))}`));
			}
			if (index === 1) return new Response("Unsupported Content-Encoding", { status: 415 });
			return sseResponse(
				createCompletedCodexSse(JSON.stringify(body.input).includes(question) ? "SAGE-411" : digest),
			);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const session = await startRetrySession(kit, model);
		await session.prompt("Review the release report.");
		await session.prompt(question);
		await session.waitForIdle();

		const [, rejected, handoff, resumed] = fetch.requests;
		expect(fetch.requests).toHaveLength(4);
		expect(rejected!.headers.get("content-encoding")).toBe("zstd");
		expect(JSON.stringify(rejected!.body.input)).toContain(question);
		const rawBytes = Buffer.byteLength(JSON.stringify(rejected!.body));
		expect(rawBytes).toBeGreaterThanOrEqual(95_000);
		expect(rawBytes > 100_000).toBe(target > 100_000);
		expect(JSON.stringify(handoff!.body.input)).not.toContain(question);
		expect(resumed!.headers.has("content-encoding")).toBe(false);
		const input = JSON.stringify(resumed!.body.input);
		expect(input).toContain("The approved release is SAGE-411.");
		expect(input.split(question)).toHaveLength(2);
		expect(Buffer.byteLength(JSON.stringify(resumed!.body))).toBeLessThanOrEqual(100_000);

		// Success with a different body after handoff says nothing about gateway encoding support.
		await session.prompt("Check the next release.");
		await session.waitForIdle();
		expect(fetch.requests[4]!.headers.get("content-encoding")).toBe("zstd");
	});

	test("reduces old serial receipts until a smaller gateway accepts the remaining work", async () => {
		await using kit = new LeanSessionKit();
		const gateway = { ...model, baseUrl: "https://small-gateway.invalid/v1" };
		const limit = 4_000;
		const fetch = captureFetch(({ body }, index) => {
			if (Buffer.byteLength(JSON.stringify(body)) <= limit) return sseResponse(createCompletedCodexSse("Done."));
			// End a stalled retry loop deterministically so the size assertion reports the regression.
			if (index >= 8) return sseResponse(createCompletedCodexSse("Still too large."));
			return new Response("Unavailable", { status: 503 });
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const session = await startRetrySession(kit, gateway);
		const history = prompt("Prepare the release reports.");
		for (let i = 0; i < 120; i++) {
			history.messages.push(
				toolCall(`save_${i}`, "write", { path: `report-${i}.txt`, content: "ready" }),
				toolResult(`save_${i}`, "write", `Committed report ${i}`),
			);
		}
		session.agent.replaceMessages(history.messages);
		await session.prompt("Summarize the completed reports.");
		await session.waitForIdle();

		const bodies = fetch.requests.map(request => request.body);
		expect(bodies[1]!.input).toEqual(bodies[0]!.input);
		const sizes = bodies.map(body => Buffer.byteLength(JSON.stringify(body)));
		for (let i = 2; i < sizes.length; i++) expect(sizes[i]!).toBeLessThan(sizes[i - 1]!);
		expect(sizes.at(-1)!).toBeLessThanOrEqual(limit);
		const last = bodies.at(-1)!;
		const input = JSON.stringify(last.input);
		expect(input).toContain("Prepare the release reports.");
		expect(input).toContain("Summarize the completed reports.");
		expect(input).toContain("Committed report 119");
		expect(input).not.toContain("Committed report 0");
		expect(JSON.stringify(session.messages)).toContain("Committed report 0");
		const reply = session.getLastAssistantMessage()!;
		expect(reply.stopReason).toBe("stop");
		expect(textContent(reply.content)).toBe("Done.");
	});

	test("keeps retrying when the paths and short bodies of attached reports exceed the recovery floor", async () => {
		await using kit = new LeanSessionKit();
		const paths = Array.from({ length: 48 }, (_, i) => `incident-report-${i}.txt`);
		await Promise.all(paths.map((path, i) => writeFile(kit.dir.join(path), `incident code: SAGE-${i}`)));
		const fetch = captureFetch((_request, index) =>
			index < 4
				? new Response("Unavailable", { status: 503 })
				: sseResponse(createCompletedCodexSse("Reports compared.")),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const session = await startRetrySession(kit, model);
		await session.prompt(`Compare the reports: ${paths.map(path => `@${path}`).join(" ")}`);
		await session.waitForIdle();
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		expect(fetch.requests).toHaveLength(5);
		const input = JSON.stringify(fetch.requests.at(-1)!.body.input);
		expect(input).toContain("Compare the reports");
		for (const path of paths) expect(input).toContain(`<file path=\\"${path}\\">`);
	});

	function expandingDigest() {
		const goal = "Review the release report.";
		const progress = "SAGE-411 already approved.";
		const log = " report evidence".repeat(2_000);
		// Keep the receipt outside the short excerpt accompanying a digest.
		const report = `${goal} ${log} ${denseText(2_000)} ${log} ${progress} ${log.slice(-1_500)}`;
		const digest = `Extracted identifiers: ${denseText(5_000)}`;
		return { goal, progress, log, report, digest };
	}

	const upload = async (body: string) => (await Bun.zstdCompress(Buffer.from(body), { level: 22 })).byteLength;

	async function checkExpansion(tokenizer: Tokenizer, original: string, report: string, digest: string) {
		expect(original).toContain(report);
		expect(tokenizer.countTokens(digest, "strict")).toBeLessThan(tokenizer.countTokens(report, "strict"));
		// Even without the summary wrapper, replacing the report enlarges the HTTP upload.
		const candidate = original.replace(report, digest);
		expect(Buffer.byteLength(candidate)).toBeLessThan(Buffer.byteLength(original));
		const before = await upload(original);
		expect(await upload(candidate)).toBeGreaterThan(before);
		return before;
	}

	test("clips the original before dispatch when both it and a larger Zstd digest exceed the cap", async () => {
		await using kit = new LeanSessionKit();
		using socket = wsSession("oversized-digest");
		const { session, limit, send } = await boundedSession(kit);
		const cap = 1_500;
		session.settings.maxUploadBytes = cap;
		const { goal, progress, report, digest } = expandingDigest();
		const summarize = vi.spyOn(compressor, "compressMessages").mockResolvedValue(digest);
		const context = prompt(report);
		const fetch = captureFetch();
		const options = { apiKey: socket.apiKey, fetch };
		const result = await streamBoundedRequest(
			session,
			limit,
			model,
			context.messages,
			context,
			options,
			send,
		).result();

		expect(result.stopReason).toBe("stop");
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(fetch.requests).toHaveLength(1);
		const { headers, body } = fetch.requests[0]!;
		expect(headers.get("content-encoding")).toBe("zstd");
		expect(await upload(JSON.stringify(body))).toBeLessThanOrEqual(cap);
		const input = JSON.stringify(body.input);
		expect(input).toContain(goal);
		expect(input).toContain(progress);
		expect(input).not.toContain(report);
		expect(input).not.toContain("Extracted identifiers:");

		// Measure both alternatives with the same Codex envelope as the sole dispatched request.
		const original = JSON.stringify(body, (_key, value) =>
			typeof value === "string" && value.includes(goal) ? report : value,
		);
		expect(await checkExpansion(session.agent.tokenizer, original, report, digest)).toBeGreaterThan(cap);
	});

	test("clips the original after two failures when a shorter digest increases the Zstd upload", async () => {
		await using kit = new LeanSessionKit();
		const role = "gpt-6.3-astra";
		const { goal, progress, log, report, digest } = expandingDigest();
		const fetch = captureFetch(({ body }, index) => {
			if (body.model === role) return sseResponse(createCompletedCodexSse(digest));
			if (index < 2) return new Response("Unavailable", { status: 503 });
			return sseResponse(createCompletedCodexSse("Report complete."));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const session = await startRetrySession(kit, model);
		session.settings.setModelRole("compress", `openai-codex/${role}`);
		await session.prompt(report);
		await session.waitForIdle();

		expect(fetch.requests.map(({ body }) => body.model)).toEqual([model.id, model.id, role, model.id]);
		const [first, retry, summary, last] = fetch.requests;
		const original = JSON.stringify(first!.body);
		expect(retry!.body.input).toEqual(first!.body.input);
		expect(JSON.stringify(summary!.body.input)).toContain(progress);
		for (const request of [first, retry, last]) expect(request!.headers.get("content-encoding")).toBe("zstd");

		const before = await checkExpansion(session.agent.tokenizer, original, report, digest);
		expect(await upload(JSON.stringify(last!.body))).toBeLessThan(before);
		const reduced = JSON.stringify(last!.body.input);
		expect(reduced).toContain(goal);
		expect(reduced).toContain(progress);
		expect(reduced).not.toContain(log);
		expect(reduced).not.toContain("Extracted identifiers:");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	test("counts a rejected Codex encoding and a failed plain retry before reducing the third upload", async () => {
		await using kit = new LeanSessionKit();
		const ws = installScriptedWebSocket();
		const fetch = captureFetch((_request, index) => {
			if (index === 0) return Response.json({ error: { message: "Invalid request" } }, { status: 400 });
			if (index === 1) return new Response("Unavailable", { status: 503 });
			return sseResponse(createCompletedCodexSse("Report complete."));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const session = await startRetrySession(kit, model);
		const attempts: number[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") attempts.push(event.attempt);
		});
		const log = " report evidence".repeat(1_500);
		await session.prompt(`Review the report. ${log} Give the verdict.`);
		await session.waitForIdle();

		expect(attempts).toEqual([1, 2]);
		expect(fetch.requests.map(request => request.headers.get("content-encoding"))).toEqual(["zstd", null, null]);
		const [first, retry, last] = fetch.requests;
		expect(JSON.stringify(first.body.input)).toContain(log);
		expect(retry.body.input).toEqual(first.body.input);
		const reduced = JSON.stringify(last.body.input);
		expect(reduced).not.toContain(log);
		expect(reduced).toContain("Give the verdict.");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");

		await session.prompt(`Check the appendix. ${log}`);
		await session.waitForIdle();
		expect(fetch.requests).toHaveLength(4);
		expect(fetch.requests[3]!.headers.get("content-encoding")).toBe("zstd");
		expect(ws.sockets).toHaveLength(0);
	});

	test("retries the full HTTP request once, then reduces it without opening a socket", async () => {
		const remote = endpoint(undefined, {
			httpResponse: (_body, index) => (index <= 2 ? new Response("Unavailable", { status: 503 }) : undefined),
		});
		await using server = remote.server;
		await using kit = new LeanSessionKit();
		const gateway = { ...model, baseUrl: `${server.url.origin}/v1` };
		const session = await startRetrySession(kit, gateway);
		const log = " report evidence".repeat(1_500);
		await session.prompt(`Review the report. ${log} Give the verdict.`);
		await session.waitForIdle();
		expect(remote.upgrades).toHaveLength(0);
		expect(remote.httpRequests).toHaveLength(3);
		const [first, retry, last] = remote.httpRequests;
		expect(JSON.stringify(first.input)).toContain(log);
		expect(retry.input).toEqual(first.input);
		const reduced = JSON.stringify(last.input);
		expect(reduced).not.toContain(log);
		expect(reduced).toContain("Give the verdict.");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});
	test("sends compressible full HTTP requests losslessly and never dispatches an irreducible body", async () => {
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
		expect(fetch.requests[0]!.headers.get("content-encoding")).toBe("zstd");
		expect(JSON.stringify(fetch.requests[0]!.body.input)).toContain(large);
		expect((await turn(prompt("Shorter request"))).stopReason).toBe("stop");
		limit.clearHistory();
		expect((await turn(prompt("Shorter branch"))).stopReason).toBe("stop");
		expect((await turn(prompt(large))).stopReason).toBe("stop");
		expect(beforePromptDispatch).toHaveBeenCalledTimes(4);
		const rejected = await turn({ ...prompt("Question"), systemPrompt: [denseText(140_000)] });
		expect(rejected.errorMessage).toContain("100000");
		expect(beforePromptDispatch).toHaveBeenCalledTimes(4);
		expect(fetch.requests).toHaveLength(4);
		expect(ws.sockets).toHaveLength(0);
		for (const { body } of fetch.requests) expect(body).not.toHaveProperty("previous_response_id");
		expect(JSON.stringify(fetch.requests[3]!.body.input)).toContain(large);
	});
});
