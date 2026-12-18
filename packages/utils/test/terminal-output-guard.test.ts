import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GUARD_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../src/terminal-output-guard.ts"));
let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-output-guard-"));
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

async function fixture(source: string) {
	const file = path.join(root, "probe.ts");
	await Bun.write(file, source);
	return file;
}

// Isolate the test runner's fds 1 and 2 from the guard. The report is stdout's last line.
async function probe<T>(args: string[], env = {}) {
	const child = Bun.spawn([process.execPath, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...env },
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	const end = stdout.lastIndexOf("\n") + 1;
	return { report: JSON.parse(stdout.slice(end)) as T, stdout: stdout.slice(0, end), stderr };
}

describe("terminal output guard", () => {
	it("redirects fds 1 and 2 only while active and refuses non-terminal outputs without force", async () => {
		const redirect = path.join(root, "redirect.log");
		const file = await fixture(`
			import { guardTerminalOutput, isTerminalOutputGuarded, releaseTerminalOutput } from ${GUARD_MODULE};
			import * as fs from "node:fs";
			const options = { force: true, stdout: true, redirectPath: process.argv[2] };
			fs.writeSync(1, "out-before\\n");
			fs.writeSync(2, "before\\n");
			const gate = guardTerminalOutput({ stdout: true });
			const forced = guardTerminalOutput(options);
			const active = [isTerminalOutputGuarded("stdout"), isTerminalOutputGuarded("stderr")];
			if (forced) {
				fs.writeSync(2, "hidden-fd2\\n");
				fs.writeSync(1, "hidden-fd1\\n");
				console.log("hidden-console");
				process.stdout.write("hidden-js\\n");
			}
			const repeated = guardTerminalOutput(options);
			releaseTerminalOutput();
			fs.writeSync(2, "after\\n");
			fs.writeSync(1, "out-after\\n");
			releaseTerminalOutput();
			fs.writeSync(2, "still-visible\\n");
			const restored = !isTerminalOutputGuarded("stdout") && !isTerminalOutputGuarded("stderr");
			process.stdout.write("js-after\\n", () =>
				fs.writeSync(1, JSON.stringify({ gate, forced, active, repeated, restored })),
			);
		`);
		const { report, stdout, stderr } = await probe<{ forced: boolean }>([file, redirect]);
		expect(report).toMatchObject({ gate: false, restored: true });
		expect(stderr).toBe("before\nafter\nstill-visible\n");
		expect(stdout).toBe("out-before\nout-after\njs-after\n");

		if (report.forced) {
			expect(report).toMatchObject({ active: [true, true], repeated: true });
			expect(await Bun.file(redirect).text()).toBe("hidden-fd2\nhidden-fd1\nhidden-console\nhidden-js\n");
		} else expect(await Bun.file(redirect).exists()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("redirects same-terminal fds 1 and 2 by default", async () => {
		const redirect = path.join(root, "redirect.log");
		// process.stdout is created before the guard, as in the TUI: Bun's writes through its own copy of the terminal.
		const file = await fixture(`
			import { guardTerminalOutput, releaseTerminalOutput, terminalOutputFd } from ${GUARD_MODULE};
			import * as fs from "node:fs";
			const ttys = [process.stdout.isTTY, process.stderr.isTTY];
			const terminal = terminalOutputFd();
			const redirected = guardTerminalOutput({ stdout: true, redirectPath: process.argv[2] });
			fs.writeSync(terminal ?? 1, JSON.stringify([...ttys, terminal !== null, redirected]) + "\\n");
			fs.writeSync(1, "fd1-redirected\\n");
			fs.writeSync(2, "fd2-redirected\\n");
			console.log("console-redirected");
			process.stdout.write("js-redirected\\n");
			fs.writeSync(terminal ?? 1, "private\\n");
			releaseTerminalOutput();
			fs.writeSync(2, "restored\\n");
			fs.writeSync(1, "fd1-restored\\n");
			process.stdout.write("js-restored\\n");
		`);

		const chunks: Buffer[] = [];
		const terminalExited = Promise.withResolvers<void>();
		const proc = Bun.spawn([process.execPath, file, redirect], {
			terminal: {
				data(_terminal, data) {
					chunks.push(Buffer.from(data));
				},
				exit() {
					terminalExited.resolve();
				},
			},
			timeout: 10_000,
		});
		const exitCode = await proc.exited;
		await terminalExited.promise;
		proc.terminal?.close();

		expect(exitCode).toBe(0);
		const output = Buffer.concat(chunks).toString("utf8").replaceAll("\r\n", "\n");
		expect(output).toBe("[true,true,true,true]\nprivate\nrestored\nfd1-restored\njs-restored\n");
		expect(await Bun.file(redirect).text()).toBe(
			"fd1-redirected\nfd2-redirected\nconsole-redirected\njs-redirected\n",
		);
	});

	it("does not create or append to runtime logs before or after a file replacement", async () => {
		const { report, stderr } = await probe<{ forced: boolean; files: string[]; body: string }>(
			[path.join(import.meta.dir, "fixtures", "terminal-output-guard-rotation-probe.ts")],
			{ OMP_CONFIG_ROOT: root, OMP_OFFLINE: "0", OMP_PROFILE: "", PI_PROFILE: "" },
		);
		expect(report.files).toEqual(["error_omp.log"]);
		expect(report.body).toBe('{"message":"retained record"}\n{"message":"new record"}\n');
		expect(stderr).toBe(
			report.forced
				? "visible startup error\nrestored\n"
				: "raw before\nvisible startup error\nraw after\nrestored\n",
		);
	});
});
