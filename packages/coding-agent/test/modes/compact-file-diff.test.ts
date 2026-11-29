import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { CompactFileDiff, type CompactDiffContext } from "@oh-my-pi/pi-coding-agent/modes/compact-file-diff";
import { initTheme } from "../../src/ui/theme/service";

function makeDiff(availableRows: () => number): CompactFileDiff {
	const field = { kind: "editor" };
	const ctx = {
		displayMode: "compact",
		viewSession: { sessionManager: { getCwd: () => process.cwd() } },
		shell: { size: () => ({ columns: 80, rows: 30 }), focused: () => field },
		composer: { field, completing: () => false },
		hyperlinks: () => true,
	} as unknown as CompactDiffContext;
	return new CompactFileDiff(ctx, availableRows);
}

function editEvent(id: string, file: string, diff: string) {
	return {
		type: "tool_execution_end" as const,
		toolCallId: id,
		toolName: "edit",
		isError: false,
		result: { content: [], details: { path: file, op: "update", diff } },
	};
}

describe("CompactFileDiff live rendering", () => {
	it("draws the upstream card by default and caps it to the rows", () => {
		initTheme();
		const file = path.resolve("a.ts");
		const diff = makeDiff(() => 8);

		// The empty turn renders first and must not consume the default card.
		expect(diff.render(80)).toEqual([]);

		diff.observe(editEvent("1", file, "@@ -1 +1 @@\n-old\n+new\n"));
		const folded = Bun.stripANSI(diff.render(80).join("\n"));
		expect(folded).toContain("Edit:");
		expect(folded).toContain("+1/-1");
		expect(folded).toContain("new");
		expect(diff.toggle()).toBe(true);

		const long = `@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => `+line ${i}`).join("\n")}\n`;
		const tall = makeDiff(() => 8);
		tall.observe(editEvent("2", path.resolve("b.ts"), long));
		tall.observe(editEvent("3", path.resolve("c.ts"), long));
		const capped = tall.render(80);
		expect(capped.length).toBeLessThanOrEqual(8);
		// A first card taller than the dock still announces the other files.
		const over = Bun.stripANSI(capped.join("\n"));
		expect(over).toContain("+1 more file");
	});

	it("keeps the card after a restore", () => {
		initTheme();
		const file = path.resolve("a.ts");
		const diff = makeDiff(() => 8);
		diff.restore([]);
		diff.observe(editEvent("1", file, "@@ -1 +1 @@\n-old\n+restored\n"));
		const rows = Bun.stripANSI(diff.render(80).join("\n"));
		expect(rows).toContain("Edit:");
		expect(rows).toContain("restored");
	});
});
