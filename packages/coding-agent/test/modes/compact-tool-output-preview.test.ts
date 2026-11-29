import { describe, expect, it } from "bun:test";
import {
	CompactToolOutputPreview,
	type CompactOutputContext,
} from "@oh-my-pi/pi-coding-agent/modes/compact-tool-output-preview";
import type {
	LiveToolOutputPreview,
	LiveToolOutputSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

function snapshot(overrides: Partial<LiveToolOutputSnapshot> = {}): LiveToolOutputSnapshot {
	return {
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: "echo hi" },
		dispatchOrder: 1,
		...overrides,
	};
}

function outputFor(preview: () => LiveToolOutputPreview | undefined): CompactToolOutputPreview {
	const ctx = {
		viewSession: { getLiveToolOutputPreview: () => preview() },
		shell: { size: () => ({ columns: 80, rows: 24 }) },
	} as unknown as CompactOutputContext;
	return new CompactToolOutputPreview(ctx);
}

describe("CompactToolOutputPreview", () => {
	it("keeps the session-retained body across a clear and maps cancelled state", () => {
		let current: LiveToolOutputPreview | undefined = {
			call: snapshot({ terminalAt: 1 }),
			text: "hello",
		};
		const output = outputFor(() => current);
		const done = output.snapshot();
		expect(done?.state).toBe("completed");
		expect(done?.call.toolName).toBe("bash");
		expect(done?.target).toBe("echo hi");
		expect(done?.text).toBe("hello");

		output.clear();
		expect(output.snapshot()?.text).toBe("hello");

		current = {
			call: snapshot({
				terminalAt: 2,
				result: {
					content: [{ type: "text", text: "partial" }],
					details: { async: { state: "cancelled", jobId: "job-1" } },
				},
			}),
			text: "partial",
		};
		const cancelled = output.snapshot();
		expect(cancelled?.state).toBe("cancelled");
		expect(cancelled?.text).toBe("partial");
	});

	it("hides output whose retention deadline has passed", () => {
		const current: LiveToolOutputPreview = {
			call: snapshot({ terminalAt: 1, expiresAt: Date.now() - 1 }),
			text: "expired",
		};
		expect(outputFor(() => current).snapshot()).toBeUndefined();
	});
});
