import { describe, expect, it } from "bun:test";
import { compactBashWork, summarizeCompactTool } from "../../src/modes/compact-tool-summary";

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

describe("compact Bash work summary", () => {
	const edit = {
		tool: "edit",
		mode: "execute",
		exitCode: 0,
		inner: { path: "src/config.ts", op: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" },
	};

	it("counts a file once across command and shell reports and acknowledges omitted changes", () => {
		const summary = compactBashWork(process.cwd(), {
			exitCode: 0,
			toolCommands: [edit],
			changes: [{ ...edit, inner: { ...edit.inner, path: "./src/config.ts" } }],
			changesOmitted: 2,
		});

		expect(summary).toBe("edit ×1 · 修改至少 1 个文件");
	});

	it.each([
		["failed", { exitCode: 1 }],
		["timed out", { exitCode: 0, timedOut: true }],
	] as const)("does not summarize a %s shell run as completed work", (_outcome, status) => {
		expect(compactBashWork(process.cwd(), { ...status, toolCommands: [edit] })).toBeUndefined();
	});
});
