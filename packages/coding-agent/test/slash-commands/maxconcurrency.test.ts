import { describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async/job-manager";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import { cfgTaskMaxConcurrency } from "../../src/task/settings";
import { useModeHarness } from "../helpers/tcodingagen19";

describe("/maxconcurrency", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({ ownedAsyncJobManager: new AsyncJobManager({}) }),
	});

	it("changes only the current session and restores the configured limit on reset or session change", async () => {
		const { mode, session, term } = h;
		cfgTaskMaxConcurrency.override(session.settings, 8);
		const run = (arg = "") => executeBuiltinSlashCommand(`/maxconcurrency ${arg}`.trim(), { ctx: mode });
		const status = vi.spyOn(mode, "showStatus");
		const warning = vi.spyOn(mode, "showWarning");
		const jobs = session.asyncJobManager!;
		expect(jobs.availableSlots).toBe(32);
		await run("1");
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b1$/));
		await run("64");
		expect(jobs.availableSlots).toBe(64);
		await run("100");
		await term.waitFor(rows => rows.some(row => row.includes("Max concurrent tasks: 100")));
		expect(cfgTaskMaxConcurrency.get(session.settings)).toBe(8);
		const gate = Promise.withResolvers<string>();
		const running: Promise<void>[] = [];
		let started = 0;
		try {
			for (let i = 0; i < 100; i++) {
				const id = jobs.register(
					"task",
					`worker-${i}`,
					({ markRunning }) => {
						markRunning();
						started++;
						return gate.promise;
					},
					{ foreground: true, queued: true },
				);
				running.push(jobs.getJob(id)!.promise);
			}
			expect(started).toBe(100);
			expect(() => jobs.register("task", "overflow", () => gate.promise)).toThrow(
				"Background job limit reached (100)",
			);
		} finally {
			gate.resolve("done");
			await Promise.all(running);
		}
		for (const arg of ["0", "101", "1.5", "16 32"]) await run(arg);
		expect(warning).toHaveBeenCalledTimes(4);
		await run();
		expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/\b100$/));
		await run("reset");
		expect(jobs.availableSlots).toBe(32);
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
