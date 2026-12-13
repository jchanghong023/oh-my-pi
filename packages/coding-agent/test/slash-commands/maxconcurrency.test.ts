import { describe, expect, it, vi } from "bun:test";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import { cfgTaskMaxConcurrency } from "../../src/task/settings";
import { useModeHarness } from "../helpers/tcodingagen19";

describe("/maxconcurrency", () => {
	const h = useModeHarness({ startTerminal: true });

	it("changes only the current session and restores the configured limit on reset or session change", async () => {
		const { mode, session, term } = h;
		cfgTaskMaxConcurrency.override(session.settings, 8);
		const run = (arg = "") => executeBuiltinSlashCommand(`/maxconcurrency ${arg}`.trim(), { ctx: mode });
		const status = vi.spyOn(mode, "showStatus");
		const warning = vi.spyOn(mode, "showWarning");
		await run("1");
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b1$/));
		await run("64");
		await term.waitFor(rows => rows.some(row => row.includes("Max concurrent tasks: 64")));
		expect(cfgTaskMaxConcurrency.get(session.settings)).toBe(8);
		for (const arg of ["0", "65", "1.5", "16 32"]) await run(arg);
		expect(warning).toHaveBeenCalledTimes(4);
		await run();
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b64$/));
		await run("reset");
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b8$/));

		await session.sessionManager.ensureOnDisk();
		const original = session.sessionManager.getSessionFile()!;
		await run("16");
		await session.newSession();
		await run();
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b8$/));
		await run("1");
		await session.switchSession(original);
		await run();
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b8$/));
	});
});
