import { describe, expect, it } from "bun:test";
import { summarizeCompactTool } from "../../src/modes/compact-tool-summary";

describe("compact tool summary", () => {
	it("counts source files for a multi-file apply_patch move", () => {
		const input = [
			"*** Begin Patch",
			"*** Update File: src/a.ts",
			"*** Move to: src/b.ts",
			"@@",
			"-a",
			"+b",
			"*** Update File: src/c.ts",
			"*** Move to: src/d.ts",
			"@@",
			"-c",
			"+d",
			"*** End Patch",
		].join("\n");
		const summary = summarizeCompactTool("apply_patch", { input });
		expect(summary.file?.countSuffix).toBe(" (2 files)");
		expect(summary.detail).toBe("src/a.ts (2 files)");
	});
});
