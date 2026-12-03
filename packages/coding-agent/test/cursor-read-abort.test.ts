import { expect, it } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type BlockState, handleServerMessage, processInteractionUpdate } from "@oh-my-pi/pi-ai/providers/cursor";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { applyGlyphCodec } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	EditToolCallSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	PiReadExecArgsSchema,
	ReadArgsSchema,
	ToolCallSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { ReadTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

const tail = "final synthetic fixture error";
const log = `${"build step ok\n".repeat(1000)}${tail}\n`;

function nativeRead(path: string, toolCallId = "normal-read"): ExecServerMessage["message"] {
	return { case: "readArgs", value: create(ReadArgsSchema, { path, toolCallId }) };
}

function piRead(path: string): ExecServerMessage["message"] {
	return { case: "piReadArgs", value: create(PiReadExecArgsSchema, { path }) };
}

function cursorRun(cwd: string, getLongLogSummarizer: NonNullable<ToolSession["getLongLogSummarizer"]>) {
	const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
	const read = new ReadTool({
		cwd,
		settings,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getLongLogSummarizer,
	});
	const glyphCodec = applyGlyphCodec({ messages: [] });
	const handlers = glyphCodec.wrapCursorExecHandlers(
		new CursorExecHandlers({
			cwd,
			tools: new Map([["read", read as unknown as AgentTool]]),
			getToolContext: () => ({ settings }) as AgentToolContext,
		}),
	);
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	const usage = { sawTokenDelta: false };
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		firstTokenTime: undefined,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		setTextBlock: block => {
			state.currentTextBlock = block;
		},
		setThinkingBlock: block => {
			state.currentThinkingBlock = block;
		},
		setToolCall: call => {
			state.currentToolCall = call;
		},
		setFirstTokenTime: () => {},
	};
	let frameId = 0;
	return {
		startEdit(path: string, toolCallId: string) {
			const edit = create(EditToolCallSchema, { args: { path, streamContent: "replacement" } });
			const toolCall = create(ToolCallSchema, { toolCallId, tool: { case: "editToolCall", value: edit } });
			processInteractionUpdate(
				{ message: { case: "toolCallStarted", value: { callId: toolCallId, toolCall } } },
				output,
				stream,
				state,
				usage,
			);
		},
		async dispatch(message: ExecServerMessage["message"], signal?: AbortSignal) {
			const value = create(ExecServerMessageSchema, { id: ++frameId, execId: `exec-${frameId}`, message });
			const msg = create(AgentServerMessageSchema, { message: { case: "execServerMessage", value } });
			const frames: Uint8Array[] = [];
			await handleServerMessage(
				msg,
				output,
				stream,
				state,
				new Map(),
				{ write: frame => void frames.push(frame) },
				handlers,
				undefined,
				usage,
				[],
				[],
				undefined,
				false,
				signal,
			);
			const frame = frames[0];
			if (!frame) throw new Error("Expected a Cursor wire reply");
			const { message: reply } = fromBinary(AgentClientMessageSchema, frame.subarray(5));
			if (reply.case !== "execClientMessage") throw new Error("Expected a Cursor exec reply");
			return reply.value.message;
		},
	};
}

it("returns an exact long-log preimage to StrReplace but summarizes ordinary Cursor reads", async () => {
	await using temp = await TempDir.create("@cursor-long-log-");
	const target = temp.join("build.log");
	await Bun.write(target, log);
	const report = "Scout reports a synthetic failure on line 1001.";
	const requests: string[] = [];
	const run = cursorRun(temp.path(), () => async ({ path }) => {
		requests.push(path);
		return report;
	});

	run.startEdit(target, "native-edit");
	const preimage = await run.dispatch(nativeRead(target, "native-edit"), new AbortController().signal);
	expect(preimage).toMatchObject({
		case: "readResult",
		value: { result: { case: "success", value: { output: { case: "content", value: log } } } },
	});
	expect(requests).toEqual([]);

	const native = await run.dispatch(nativeRead(target));
	if (native.case !== "readResult" || native.value.result.case !== "success") {
		throw new Error("Expected a successful native read");
	}
	const { output, totalLines, fileSize } = native.value.result.value;
	expect(totalLines).toBe(1001);
	expect(fileSize).toBe(BigInt(Buffer.byteLength(log, "utf8")));
	if (output.case !== "content") throw new Error("Expected native read text");
	expect(output.value).toContain(report);
	expect(output.value).not.toContain(tail);

	const modern = await run.dispatch(piRead(target));
	if (modern.case !== "piReadResult" || modern.value.result.case !== "success") {
		throw new Error("Expected a successful Pi read");
	}
	expect(modern.value.result.value.output).toContain(report);
	expect(modern.value.result.value.output).not.toContain(tail);
	expect(requests).toEqual([target, target]);
});

it("omits the total line count for a summarized Cursor read when only the source size is known", async () => {
	await using temp = await TempDir.create("@cursor-long-log-");
	const target = temp.join("build.log");
	const sourceSize = await Bun.write(target, `${log}${"x".repeat(SNAPSHOT_MAX_BYTES)}`);
	const report = "Scout found a synthetic failure.";
	const run = cursorRun(temp.path(), () => async () => report);

	const native = await run.dispatch(nativeRead(target));
	if (native.case !== "readResult" || native.value.result.case !== "success") {
		throw new Error("Expected a successful native read");
	}
	const { output, totalLines, fileSize } = native.value.result.value;
	if (output.case !== "content") throw new Error("Expected native read text");
	expect(output.value).toContain(report);
	expect(totalLines).toBe(0); // The protobuf default for an omitted, unknown count.
	expect(fileSize).toBe(BigInt(sourceSize));
});

it.each([
	["native read", nativeRead, "readResult"],
	["Pi read", piRead, "piReadResult"],
] as const)("cancels a delegated %s without sending original log content", async (_name, frame, resultCase) => {
	await using temp = await TempDir.create("@cursor-log-abort-");
	const target = temp.join("build.log");
	await Bun.write(target, log);
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const release = Promise.withResolvers<void>();
	const run = cursorRun(temp.path(), () => async (_request, signal) => {
		const finish = () => release.resolve();
		signal?.addEventListener("abort", finish, { once: true });
		try {
			entered.resolve(signal);
			await release.promise;
			return undefined; // Without parent cancellation this would fall back to the log content.
		} finally {
			signal?.removeEventListener("abort", finish);
		}
	});
	const turn = new AbortController();
	const pending = run.dispatch(frame(target), turn.signal);
	try {
		const signal = await Promise.race([
			entered.promise,
			pending.then(() => {
				throw new Error("Read completed without dispatching a summary");
			}),
		]);
		expect(signal).toBe(turn.signal);
		turn.abort(new Error("Synthetic Cursor turn cancellation"));
		expect(await pending).toMatchObject({ case: resultCase, value: { result: { case: "error" } } });
	} finally {
		turn.abort();
		release.resolve();
		await pending;
	}
});
