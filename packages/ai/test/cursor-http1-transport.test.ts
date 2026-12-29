import { expect, it } from "bun:test";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { REQUEST_BODY_LIMIT, REQUEST_SIZE_EXCEEDED, type RequestBudget } from "@oh-my-pi/pi-ai/utils/request-budget";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	ExecServerMessageSchema,
	ListMcpResourcesExecArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import {
	cursorConnectFrame,
	cursorTextFrame,
	cursorTurnEndedFrame,
	startCursorRunSse,
	userMessage,
} from "./helpers/uai7";

function listResourcesFrame(id: number) {
	const args = create(ListMcpResourcesExecArgsSchema, { server: "fixture" });
	const exec = create(ExecServerMessageSchema, {
		id,
		execId: "fixture",
		message: { case: "listMcpResourcesExecArgs", value: args },
	});
	const frame = create(AgentServerMessageSchema, { message: { case: "execServerMessage", value: exec } });
	return cursorConnectFrame(toBinary(AgentServerMessageSchema, frame));
}

async function drain(response: AssistantMessageEventStream, onEvent?: (type: string) => void) {
	const terminalEvents: string[] = [];
	for await (const event of response) {
		onEvent?.(event.type);
		if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
	}
	return { result: await response.result(), terminalEvents };
}

it("streams through RunSSE and sends a unary AgentClientMessage through BidiAppend", async () => {
	const opens: Array<{ id: string; streaming: string | null }> = [];
	const appends: Array<{
		id: string | undefined;
		seq: bigint;
		message: string | undefined;
		streaming: string | null;
	}> = [];
	const runSse = startCursorRunSse({
		onOpen(request, id) {
			opens.push({ id, streaming: request.headers.get("x-cursor-streaming") });
		},
		onAppend(request, append) {
			appends.push({
				id: append.requestId?.requestId,
				seq: append.appendSeqno,
				message: fromBinary(AgentClientMessageSchema, append.dataBinary).message.case,
				streaming: request.headers.get("x-cursor-streaming"),
			});
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "http1 ok" })]);
		expect(opens).toEqual([{ id: expect.any(String), streaming: "true" }]);
		expect(appends).toEqual([{ id: opens[0]?.id, seq: 0n, message: "runRequest", streaming: "true" }]);
	} finally {
		runSse.stop();
	}
});

it.each([
	{ transport: undefined, extraByte: 0 },
	{ transport: "auto" as const, extraByte: 0 },
	{ transport: undefined, extraByte: 1 },
])(
	"uses independent bounded POSTs for Cursor tool replies in mode $transport ($extraByte byte over)",
	async ({ transport, extraByte }) => {
		const appends: Array<{ seq: bigint; bytes: number }> = [];
		const firstDescriptionLength = 60_000;
		let controller: ReadableStreamDefaultController<Uint8Array>;
		let executions = 0;
		let payloads = 0;
		const runSse = startCursorRunSse({
			onAppend(request, append) {
				appends.push({ seq: append.appendSeqno, bytes: Number(request.headers.get("content-length")) });
				if (append.appendSeqno === 1n) controller.enqueue(listResourcesFrame(2));
				if (append.appendSeqno === 2n) {
					controller.enqueue(cursorTextFrame("Both tool results received"));
					controller.enqueue(cursorTurnEndedFrame());
					controller.close();
				}
			},
			onRun(stream) {
				controller = stream;
				controller.enqueue(listResourcesFrame(1));
			},
		});
		try {
			const requestBudget: RequestBudget = { httpOnly: false };
			const { result, terminalEvents } = await drain(
				runSse.turn({
					transport,
					requestBudget,
					onPayload() {
						payloads++;
					},
					execHandlers: {
						listMcpResources: async () => {
							// The second reply has the same protobuf overhead as the first: both seqnos, both
							// exec ids, and the two length encodings have the same widths.
							const length =
								++executions === 1
									? firstDescriptionLength
									: REQUEST_BODY_LIMIT + extraByte - (appends[1]!.bytes - firstDescriptionLength);
							return [{ uri: "fixture://result", server: "fixture", description: "a".repeat(length) }];
						},
					},
				}),
			);
			expect(terminalEvents).toEqual([extraByte ? "error" : "done"]);
			if (extraByte) {
				expect(result.errorMessage).toContain(`(${REQUEST_BODY_LIMIT + 1} bytes)`);
				expect(appends.map(({ seq }) => seq)).toEqual([0n, 1n]);
			} else {
				expect(result.content).toContainEqual(
					expect.objectContaining({ type: "text", text: "Both tool results received" }),
				);
				expect(appends.map(({ seq }) => seq)).toEqual([0n, 1n, 2n]);
				expect(appends[2]!.bytes).toBe(REQUEST_BODY_LIMIT);
			}
			expect(requestBudget.rejected).toBeUndefined();
			expect(appends[0]!.bytes).toBeLessThan(REQUEST_BODY_LIMIT);
			expect(appends[1]!.bytes).toBeGreaterThan(firstDescriptionLength);
			expect(appends[1]!.bytes).toBeLessThan(REQUEST_BODY_LIMIT);
			expect(executions).toBe(2);
			expect(payloads).toBe(1);
			expect(runSse.runSseOpens).toBe(1);
		} finally {
			runSse.stop();
		}
	},
	2_000,
);

it.each(["http1", "http2"] as const)(
	"refuses the oversized initial Cursor upload over %s before dispatch",
	async transport => {
		const runSse = startCursorRunSse();
		try {
			const requestBudget: RequestBudget = { httpOnly: false };
			const data = Buffer.alloc(REQUEST_BODY_LIMIT).toBase64();
			const result = await runSse
				.turn(
					{ transport, requestBudget },
					{ messages: [userMessage([{ type: "image", mimeType: "image/png", data }])] },
				)
				.result();
			expect(result.errorMessage).toContain(REQUEST_SIZE_EXCEEDED);
			expect(requestBudget.rejected?.bytes).toBeGreaterThan(REQUEST_BODY_LIMIT);
			expect(runSse.runSseOpens).toBe(0);
		} finally {
			runSse.stop();
		}
	},
);

it.each([true, false])(
	"reports Cursor initial append HTTP 413 diagnostics (bounded: %s)",
	async bounded => {
		const runSse = startCursorRunSse({
			onAppend: () =>
				Response.json(
					{
						code: "resource_exhausted",
						message: "Too large",
						details: [{ type: "fixture.Limit", debug: { limit: 1000 } }],
					},
					{ status: 413 },
				),
		});
		try {
			const requestBudget: RequestBudget | undefined = bounded ? { httpOnly: false } : undefined;
			const result = await runSse.turn({ transport: "http1", requestBudget }).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("fixture.Limit");
			if (bounded) {
				expect(result.errorMessage).toContain("HTTP 413");
				expect(requestBudget?.rejected).toEqual({ bytes: expect.any(Number), incremental: false, remote: true });
			} else {
				expect(result.errorMessage).toStartWith("Connect error resource_exhausted: Too large");
			}
		} finally {
			runSse.stop();
		}
	},
	2_000,
);

it.each([
	{ body: "Request body too large", size: true },
	{ body: "Permission denied", size: false },
	{ body: "Invalid API key: payload too large", size: false },
	{ body: "Rate limited: request entity too large", size: false },
])("classifies Cursor initial append 403: $body", async ({ body, size }) => {
	const requestBudget: RequestBudget = { httpOnly: false };
	const runSse = startCursorRunSse({ onAppend: () => new Response(body, { status: 403 }) });
	try {
		const result = await runSse.turn({ requestBudget }).result();
		expect(result.errorMessage).toContain("HTTP 403");
		expect(runSse.runSseOpens).toBe(1);
		if (size) expect(requestBudget.rejected).toEqual({ bytes: expect.any(Number), incremental: false, remote: true });
		else expect(requestBudget.rejected).toBeUndefined();
	} finally {
		runSse.stop();
	}
});

it.each([403, 413])("does not replay a Cursor tool when its result upload returns HTTP %i", async status => {
	let executions = 0;
	const requestBudget: RequestBudget = { httpOnly: false };
	const runSse = startCursorRunSse({
		onRun(controller) {
			controller.enqueue(listResourcesFrame(1));
		},
		onAppend(_request, append) {
			if (append.appendSeqno !== 0n) return new Response("Payload too large", { status });
		},
	});
	try {
		const result = await runSse
			.turn({
				requestBudget,
				execHandlers: {
					async listMcpResources() {
						executions++;
						return [];
					},
				},
			})
			.result();
		expect(result.errorMessage).toContain(`HTTP ${status}`);
		expect(executions).toBe(1);
		expect(requestBudget.rejected).toBeUndefined();
	} finally {
		runSse.stop();
	}
});

it("does not upload an oversized Cursor tool reply or refit the prompt after starting generation", async () => {
	const appends: bigint[] = [];
	let executions = 0;
	const runSse = startCursorRunSse({
		onAppend(_request, append) {
			appends.push(append.appendSeqno);
		},
		onRun(controller) {
			controller.enqueue(cursorTextFrame("partial"));
			controller.enqueue(listResourcesFrame(1));
		},
	});
	try {
		const requestBudget: RequestBudget = { httpOnly: false };
		const { result } = await drain(
			runSse.turn({
				transport: "http1",
				requestBudget,
				execHandlers: {
					listMcpResources: async () => {
						executions++;
						return [{ uri: "fixture://result", server: "fixture", description: "a".repeat(REQUEST_BODY_LIMIT) }];
					},
				},
			}),
		);
		expect(result.errorMessage).toContain(REQUEST_SIZE_EXCEEDED);
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial" }));
		expect(appends).toEqual([0n]);
		expect(executions).toBe(1);
		expect(requestBudget.rejected).toBeUndefined();
	} finally {
		runSse.stop();
	}
}, 2_000);

it("settles a turn with the error an end-stream frame carries", async () => {
	const runSse = startCursorRunSse({
		onRun(controller) {
			controller.enqueue(cursorTextFrame("partial"));
			controller.enqueue(cursorConnectFrame(Buffer.from('{"error":{"code":"resource_exhausted"}}'), 0x02));
			controller.close();
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("resource_exhausted");
	} finally {
		runSse.stop();
	}
}, 2_000);

it("settles a caller abort on a live RunSSE stream as aborted", async () => {
	const abort = new AbortController();
	const runSse = startCursorRunSse({
		onRun(controller) {
			// turnEnded without a transport close must not turn the subsequent abort into a success.
			controller.enqueue(Buffer.concat([cursorTextFrame("partial"), cursorTurnEndedFrame()]));
		},
	});
	try {
		const { result, terminalEvents } = await drain(
			runSse.turn({ transport: "http1", signal: abort.signal }),
			type => {
				if (type === "text_delta") abort.abort();
			},
		);
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("aborted");
	} finally {
		runSse.stop();
	}
}, 2_000);
