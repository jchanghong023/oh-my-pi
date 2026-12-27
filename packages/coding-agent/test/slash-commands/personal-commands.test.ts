import { expect, test } from "bun:test";
import type { InteractiveModeContext } from "../../src/modes/types";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

test("jchime forwards symptoms as clues and requires permission before recovery", async () => {
	const symptoms = "按 Ctrl+Space 后没有候选框";
	const ctx = { session: { sessionManager: { getCwd: () => process.cwd() } } } as InteractiveModeContext;
	const prompt = await executeBuiltinSlashCommand(`/jchime ${symptoms}`, { ctx, draftDetached: true });

	expect(prompt).toEqual(
		expect.stringMatching(new RegExp(`症状[^。\\n]*线索[^。\\n]*\\n\\s*${RegExp.escape(symptoms)}`)),
	);
	expect(prompt).toEqual(expect.stringMatching(/权限未确认[^。\n]*只读[^。\n]*NEVER[^。\n]*恢复/));
});
