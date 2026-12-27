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

it("does not upload an oversized Cursor tool reply after starting generation", async () => {
	const appends: bigint[] = [];
	const runSse = startCursorRunSse({
		onAppend(_request, append) {
			appends.push(append.appendSeqno);
		},
		onRun(controller) {
			const args = create(ListMcpResourcesExecArgsSchema, { server: "fixture" });
			const exec = create(ExecServerMessageSchema, {
				id: 1,
				execId: "fixture",
				message: { case: "listMcpResourcesExecArgs", value: args },
			});
			const frame = create(AgentServerMessageSchema, { message: { case: "execServerMessage", value: exec } });
			controller.enqueue(cursorTextFrame("partial"));
			controller.enqueue(cursorConnectFrame(toBinary(AgentServerMessageSchema, frame)));
		},
	});
	try {
		const requestBudget: RequestBudget = { httpOnly: false };
		const { result } = await drain(
			runSse.turn({
				transport: "http1",
				requestBudget,
				execHandlers: {
					listMcpResources: async () => [
						{ uri: "fixture://result", server: "fixture", description: "a".repeat(REQUEST_BODY_LIMIT) },
					],
				},
			}),
		);
		expect(result.errorMessage).toContain(REQUEST_SIZE_EXCEEDED);
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial" }));
		expect(appends).toEqual([0n]);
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
