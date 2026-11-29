import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	disposeProgramStatus,
	holdBlockedStatus,
	initProgramStatus,
	promptZonesEnabled,
	resendProgramStatus,
	setProgramStatusEnabled,
	setProgramStatusSupported,
	setRunStatus,
	settleStartupRun,
} from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { type ActiveTerminalHarness, startActiveTerminal } from "./helpers/active-terminal";

// OSC 7501 Program Status Protocol reports, as the terminal parses them:
// https://mitchellh.com/writing/program-status-osc7501
const report = (body: string) => `\x1b]7501;${body}\x1b\\`;
const CLEAR = report("state=clear");

/** Decode the `msg` value of a report back into the text a terminal would show. */
function decodedMsg(sequence: string): Uint8Array {
	const value = /:msg=([A-Za-z0-9+/=]+)\x1b\\$/.exec(sequence)?.[1];
	if (!value) throw new Error(`no msg in ${JSON.stringify(sequence)}`);
	return Buffer.from(value, "base64");
}

describe("run status OSC 7501 reporting", () => {
	let writes: string[] = [];
	let prevHeadless = false;
	let terminal: ActiveTerminalHarness;

	beforeEach(async () => {
		// The title is a separate surface with its own suite; keep its writes and spinner out of these.
		vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		prevHeadless = setTerminalHeadless(false);
		terminal = await startActiveTerminal();
		writes = terminal.routed;
		// Order-independent baseline: the UI owns the terminal, reporting on and confirmed, idle reported.
		initProgramStatus();
		setProgramStatusEnabled(true);
		setProgramStatusSupported(true);
		setRunStatus({ state: "idle" });
		writes.length = 0;
	});

	afterEach(async () => {
		disposeProgramStatus();
		await terminal.stop();
		terminal.dispose();
		vi.restoreAllMocks();
		setTerminalHeadless(prevHeadless);
	});

	it("writes each transition as a whole root record, once, with kind only when blocked and msg as one clean line", () => {
		setRunStatus({ state: "working" });
		setRunStatus({ state: "working" });
		holdBlockedStatus({
			state: "blocked",
			kind: "question",
			msg: "\x1b[1mWhich branch?\x1b[0m\n\tmain or dev?",
		})();
		setRunStatus({ state: "done" });
		setRunStatus({ state: "error", msg: "boom" });
		setRunStatus({ state: "error", msg: " \n " });

		expect(writes).toEqual([
			report("state=working:app=omp"),
			report(
				`state=blocked:kind=question:app=omp:msg=${Buffer.from("Which branch? main or dev?").toString("base64")}`,
			),
			report("state=working:app=omp"),
			report("state=done:app=omp"),
			report(`state=error:app=omp:msg=${Buffer.from("boom").toString("base64")}`),
			report("state=error:app=omp"),
		]);
	});

	it("cuts a long msg on a character boundary within the protocol's 2048-byte decoded limit", () => {
		setRunStatus({ state: "error", msg: `a${"😀".repeat(1000)}` });

		expect(writes).toHaveLength(1);
		const text = decodedMsg(writes[0]!);
		expect(text.length).toBeLessThanOrEqual(2048);
		expect(new TextDecoder("utf-8", { fatal: true }).decode(text)).toMatch(/^a😀+…$/u);
		expect(Buffer.byteLength(writes[0]!)).toBeLessThanOrEqual(4096);
	});

	it("clears the record at teardown and writes nothing more until the UI claims the terminal again", () => {
		setRunStatus({ state: "done" });
		writes.length = 0;

		disposeProgramStatus();
		setRunStatus({ state: "working" });
		resendProgramStatus();
		expect(writes).toEqual([CLEAR]);

		writes.length = 0;
		initProgramStatus();
		setRunStatus({ state: "idle" });
		setProgramStatusSupported(true);
		expect(writes).toEqual([report("state=idle:app=omp")]);
	});

	it("clears the record when turned off and reports the current status only once turned back on is confirmed", () => {
		setRunStatus({ state: "working" });
		writes.length = 0;

		setProgramStatusEnabled(false);
		holdBlockedStatus({ state: "blocked", kind: "permission" });
		setProgramStatusEnabled(true);
		expect(writes).toEqual([CLEAR]);

		setProgramStatusSupported(true);
		expect(writes).toEqual([CLEAR, report("state=blocked:kind=permission:app=omp")]);
	});

	it("writes no record before the probe confirms support, then sends the current state once", () => {
		setProgramStatusSupported(false);
		writes.length = 0;

		setRunStatus({ state: "working" });
		holdBlockedStatus({ state: "blocked", kind: "question", msg: "Deploy?" });
		expect(writes).toEqual([]);

		setProgramStatusSupported(true);
		expect(writes).toEqual([
			report(`state=blocked:kind=question:app=omp:msg=${Buffer.from("Deploy?").toString("base64")}`),
		]);

		// A repeated confirmation does not report the same record twice.
		setProgramStatusSupported(true);
		expect(writes).toHaveLength(1);
	});

	it("re-sends prompt-invalidated working and blocked records but never repeats a done result", () => {
		setRunStatus({ state: "working" });
		resendProgramStatus();
		const release = holdBlockedStatus({
			state: "blocked",
			kind: "permission",
			msg: "Approve the command?",
		});
		resendProgramStatus();
		release();
		setRunStatus({ state: "done" });
		resendProgramStatus();

		expect(writes).toEqual([
			report("state=working:app=omp"),
			report("state=working:app=omp"),
			report(`state=blocked:kind=permission:app=omp:msg=${Buffer.from("Approve the command?").toString("base64")}`),
			report(`state=blocked:kind=permission:app=omp:msg=${Buffer.from("Approve the command?").toString("base64")}`),
			report("state=working:app=omp"),
			report("state=done:app=omp"),
		]);
	});

	it("reports the newest open wait over the run's own transitions, then the run's current status", () => {
		const blocked = (msg: string) =>
			report(`state=blocked:kind=question:app=omp:msg=${Buffer.from(msg).toString("base64")}`);
		setRunStatus({ state: "working" });
		const first = holdBlockedStatus({
			state: "blocked",
			kind: "question",
			msg: "Use Postgres?",
		});
		// The run ends under the open wait: the user is still being asked.
		setRunStatus({ state: "done" });
		const second = holdBlockedStatus({
			state: "blocked",
			kind: "question",
			msg: "Deploy now?",
		});
		second();
		first();

		expect(writes).toEqual([
			report("state=working:app=omp"),
			blocked("Use Postgres?"),
			blocked("Deploy now?"),
			blocked("Use Postgres?"),
			report("state=done:app=omp"),
		]);
	});

	it("boots with a command-line prompt as working, never idle, and settles to idle only when no run reported", () => {
		disposeProgramStatus();
		writes.length = 0;

		// The prompt runs: its own `working` and `done` replace the startup hold.
		initProgramStatus({ startupRun: true });
		setProgramStatusEnabled(true);
		setProgramStatusSupported(true);
		setRunStatus({ state: "working" });
		setRunStatus({ state: "done" });
		settleStartupRun();
		expect(writes).toEqual([report("state=working:app=omp"), report("state=done:app=omp")]);

		disposeProgramStatus();
		writes.length = 0;

		// The prompt fails before its turn starts: the hold goes back to idle.
		initProgramStatus({ startupRun: true });
		// The title separator shows the hold too, not only the record.
		expect(titleGenerator.setTerminalTitleState).toHaveBeenLastCalledWith("working");
		setProgramStatusEnabled(true);
		setProgramStatusSupported(true);
		settleStartupRun();
		expect(writes).toEqual([report("state=working:app=omp"), report("state=idle:app=omp")]);
	});

	it("keeps prompt navigation before negotiation and suppresses prompt marks only after confirmation", () => {
		// User messages can mark their scrollback rows while this reads true.
		const marked = () => promptZonesEnabled();

		// An unknown terminal may ignore OSC 7501; `agent_start` reports
		// working before the bubble reaches scrollback.
		setProgramStatusSupported(false);
		setRunStatus({ state: "working" });
		expect(marked()).toBe(true);
		setProgramStatusSupported(true);
		expect(marked()).toBe(false);
		const release = holdBlockedStatus({ state: "blocked", kind: "question" });
		expect(marked()).toBe(false);
		setProgramStatusSupported(false);
		expect(marked()).toBe(true);
		release();

		setProgramStatusSupported(true);
		setProgramStatusEnabled(false);
		expect(marked()).toBe(true);
		setProgramStatusEnabled(true);
		expect(marked()).toBe(true);
		setProgramStatusSupported(true);
		expect(marked()).toBe(false);
		setRunStatus({ state: "done" });
		expect(marked()).toBe(true);
		// A dialog opened after the run settled holds a droppable `blocked` record too.
		const releaseIdle = holdBlockedStatus({
			state: "blocked",
			kind: "permission",
		});
		expect(marked()).toBe(false);
		releaseIdle();
		expect(marked()).toBe(true);
		setRunStatus({ state: "working" });
		disposeProgramStatus();
		expect(marked()).toBe(true);
		initProgramStatus();
		setRunStatus({ state: "working" });
		expect(marked()).toBe(true);
	});
});
