import { expect, test } from "bun:test";
import type { AgentProgress } from "../../../src/task/task-details";
import { progressRows, type RowContext } from "../../../src/ui/tools/task/rows";

const cx: RowContext = {
	glyph: () => "",
	expandKey: () => "ctrl+o",
	expanded: true,
	nowMs: 0,
	frozen: false,
};

function progress(recentOutput: string[]): AgentProgress {
	return {
		index: 0,
		id: "Anna",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "inspect output",
		recentTools: [],
		recentOutput,
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};
}

test("recent output keeps real exit-code and timing lines while stripping generated notices", () => {
	// recentOutput is newest first: the generated notice trails the real agent lines.
	const lines = progressRows(
		cx,
		progress(["[Showing lines 1-4 of 9. Use offset=5 to continue.]", "[exit code 0]", "[took 2.5s]"]),
		[],
		[],
		120,
	);
	const text = lines.map(line => line.map(part => part.t).join("")).join("\n");
	expect(text).toContain("[took 2.5s]");
	expect(text).toContain("[exit code 0]");
	expect(text).not.toContain("Showing lines");
});
