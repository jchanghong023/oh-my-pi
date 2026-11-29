import { describe, expect, it } from "bun:test";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { LiveToolOutputState } from "@oh-my-pi/pi-coding-agent/session/live-tool-output";
import { toolOutputText } from "@oh-my-pi/pi-coding-agent/session/live-tool-output-text";

function start(toolCallId = "call-1", toolName = "bash", args: unknown = { command: "echo hi" }): AgentSessionEvent {
	return { type: "tool_execution_start", toolCallId, toolName, args };
}

function update(toolCallId: string, text: string, async: Record<string, unknown>): AgentSessionEvent {
	return {
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		args: {},
		partialResult: { content: [{ type: "text", text }], details: { async } },
	};
}

function end(toolCallId: string, text: string, async: Record<string, unknown>): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId,
		toolName: "bash",
		result: { content: [{ type: "text", text }], details: { async } },
	};
}

describe("LiveToolOutputState", () => {
	it("keeps a background call's output through its terminal frame and arms the run's retention", () => {
		const state = new LiveToolOutputState();
		state.setRunActive(true, 1_000);
		state.observe(start(), 1_000);
		state.observe(
			update("call-1", "first line\n[backgrounded as job-1, killed at 10s total; never poll]", {
				state: "running",
				jobId: "job-1",
			}),
			1_100,
		);
		state.observe(end("call-1", "first line", { state: "running", jobId: "job-1" }), 1_200);
		expect(state.preview()?.text).toBe("first line");

		state.observe(update("call-1", "last line", { state: "completed", jobId: "job-1" }), 1_300);
		state.setRunActive(false, 2_000);
		const preview = state.preview();
		expect(preview?.text).toBe("last line");
		expect(preview?.call.terminalAt).toBe(1_300);
		expect(preview?.call.expiresAt).toBe(5_000);
	});

	it("keeps cancellation facts instead of projecting a completed result", () => {
		const state = new LiveToolOutputState();
		state.setRunActive(true, 1_000);
		state.observe(start(), 1_000);
		state.observe(update("call-1", "partial", { state: "running", jobId: "job-1" }), 1_100);
		state.observe(end("call-1", "partial", { state: "running", jobId: "job-1" }), 1_200);
		state.observe(update("call-1", "partial", { state: "cancelled", jobId: "job-1" }), 1_300);
		const call = state.preview()?.call;
		expect(call?.terminalAt).toBe(1_300);
		expect((call?.result?.details as { async?: { state?: string } } | undefined)?.async?.state).toBe("cancelled");
	});
});

describe("toolOutputText", () => {
	it("drops shell notices, decoration and blank rows while keeping real output", () => {
		const result = {
			content: [
				{
					type: "text",
					text: "\nreal output\n   │\n\n[exit code 0]\n[backgrounded as job-1, killed at 10s total; result arrives as follow-up; never poll]",
				},
			],
			details: { async: { state: "running", jobId: "job-1" }, exitCode: 0 },
		};
		expect(toolOutputText("bash", result)).toBe("real output");
	});
});
