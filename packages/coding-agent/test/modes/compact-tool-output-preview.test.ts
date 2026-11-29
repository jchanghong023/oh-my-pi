import * as path from "node:path";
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

function outputFor(
	preview: () => LiveToolOutputPreview | undefined,
	coveredDiff?: (toolCallId: string, file: string, width: number) => string | undefined,
): CompactToolOutputPreview {
	const ctx = {
		displayMode: "compact",
		viewSession: {
			getLiveToolOutputPreview: (project?: (value: LiveToolOutputPreview) => string) => {
				const selected = preview();
				if (!selected || !project) return selected;
				const text = project(selected);
				return text ? { call: selected.call, text } : undefined;
			},
			sessionManager: { getCwd: () => process.cwd() },
		},
		shell: { size: () => ({ columns: 80, rows: 24 }) },
	} as unknown as CompactOutputContext;
	return new CompactToolOutputPreview(ctx, () => 4, coveredDiff);
}

describe("CompactToolOutputPreview", () => {
	it("keeps the session-retained body across a clear and maps cancelled state", () => {
		let current: LiveToolOutputPreview | undefined = {
			call: snapshot({ terminalAt: 1 }),
			text: "hello",
		};
		const output = outputFor(() => current);
		expect(output.render(80).join("\n")).toContain("Done · bash");
		expect(output.render(80).join("\n")).toContain("hello");

		output.clear();
		expect(output.render(80).join("\n")).toContain("hello");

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
		expect(output.render(80).join("\n")).toContain("Cancelled · bash");
	});

	it("projects out output that the open file diff already shows", () => {
		const file = path.resolve("a.ts");
		const current: LiveToolOutputPreview = {
			call: snapshot({
				toolName: "write",
				args: { path: file },
				terminalAt: 1,
				result: {
					content: [{ type: "text", text: "" }],
					details: { resolvedPath: file, diff: "-old\n+new" },
				},
			}),
			text: `Successfully wrote 8 bytes to ${file}\nkept line`,
		};
		const output = outputFor(
			() => current,
			(_toolCallId, target) => (target === file ? "-old\n+new" : undefined),
		);
		const rendered = output.render(80).join("\n");
		expect(rendered).toContain("kept line");
		expect(rendered).not.toContain("Successfully wrote");
	});

	it("hides output whose retention deadline has passed", () => {
		const current: LiveToolOutputPreview = {
			call: snapshot({ terminalAt: 1, expiresAt: Date.now() - 1 }),
			text: "expired",
		};
		expect(outputFor(() => current).render(80)).toEqual([]);
	});
});
