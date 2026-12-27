import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import * as env from "@oh-my-pi/pi-utils/env";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { watchBinaryUpdate } from "../src/modes/interactive/binary-update-notice";

afterEach(() => vi.restoreAllMocks());

function start(signal: AbortSignal, messages: string[]) {
	vi.spyOn(dirs, "isCompanyOffline").mockReturnValue(true);
	vi.spyOn(env, "isCompiledBinary").mockReturnValue(true);
	const interval = vi.spyOn(globalThis, "setInterval");
	watchBinaryUpdate(process.cwd(), signal, message => messages.push(message));
	const [tick, delay] = interval.mock.calls[0]!;
	expect(delay).toBe(300_000);
	return tick;
}

it.skipIf(process.platform !== "linux")(
	"waits through unusable publications and repeats the restart notice for an identical replacement",
	async () => {
		await using dir = await TempDir.create("omp-notice-");
		const file = dir.join("omp");
		const running = dir.join(".nfs-old");
		await fs.writeFile(file, "same bytes", { mode: 0o755 });
		await fs.link(file, running);
		const stat = fs.stat;
		let canReadPublication = true;
		const lookup = vi.spyOn(fs, "stat").mockImplementation(((...args: Parameters<typeof fs.stat>) => {
			if (args[0] === "/proc/self/exe") args[0] = running;
			else {
				if (!canReadPublication) {
					return Promise.reject(Object.assign(new Error("Permission denied"), { code: "EACCES" }));
				}
				args[0] = file;
			}
			return stat(...args);
		}) as typeof fs.stat);
		const controller = new AbortController();
		const messages: string[] = [];
		try {
			const tick = start(controller.signal, messages);
			expect(lookup).not.toHaveBeenCalled();
			await tick();
			expect(messages).toHaveLength(0);
			const unavailable = "⚠ OMP 程序文件暂不可用，请暂勿退出，等待更新完成。";
			await fs.unlink(file);
			await tick();
			expect(messages.splice(0)).toEqual([unavailable]);

			await fs.mkdir(file);
			await fs.chmod(file, 0o755);
			await tick();
			expect(messages.splice(0)).toEqual([unavailable]);

			await fs.rmdir(file);
			await fs.writeFile(file, "");
			await fs.chmod(file, 0o755);
			await tick();
			expect(messages.splice(0)).toEqual([unavailable]);

			await fs.copyFile(running, file);
			await fs.chmod(file, 0o644);
			await tick();
			expect(messages.splice(0)).toEqual([unavailable]);

			await fs.chmod(file, 0o755);
			canReadPublication = false;
			await tick();
			expect(messages).toEqual([]);
			canReadPublication = true;
			await tick();
			await tick();
			expect(messages).toEqual([expect.stringContaining("/resume"), expect.stringContaining("请尽快重启")]);
			expect(messages[1]).toBe(messages[0]);
		} finally {
			controller.abort();
		}
	},
);

it.skipIf(process.platform !== "linux")("checks a relative PATH launcher after chdir without PWD", async () => {
	await using dir = await TempDir.create("omp-notice-path-");
	const launcher = dir.join("bin", "omp");
	const probe = dir.join("probe.ts");
	await fs.mkdir(dir.join("bin"));
	await fs.symlink(process.execPath, launcher);
	await Bun.write(
		probe,
		`
import * as fs from "node:fs/promises";
import { watchBinaryUpdate } from ${JSON.stringify(`${import.meta.dir}/../src/modes/interactive/binary-update-notice.ts`)};
let tick;
globalThis.setInterval = callback => {
	tick = callback;
	return { unref() { return this; } };
};
const launcher = process.argv[2];
if (process.env.PWD !== undefined) throw new Error("Fixture inherited PWD");
const controller = new AbortController();
const launchDir = process.cwd();
process.chdir("/");
watchBinaryUpdate(launchDir, controller.signal, message => console.log(message));
await tick();
await fs.unlink(launcher);
await fs.symlink("/bin/sh", launcher);
await tick();
await fs.unlink(launcher);
await tick();
controller.abort();
`,
	);
	const child = Bun.spawn(["/usr/bin/env", "-u", "PWD", "omp", probe, launcher], {
		cwd: dir.path(),
		env: { ...process.env, PATH: "bin", PWD: undefined, OMP_OFFLINE: "1", PI_COMPILED: "true" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const stdout = await new Response(child.stdout).text();
	expect(await child.exited).toBe(0);
	expect(stdout.match(/请尽快重启/g)).toHaveLength(1);
	expect(stdout.match(/请暂勿退出/g)).toHaveLength(1);
});

it.skipIf(process.platform !== "linux")("skips overlapping checks and ignores late results after exit", async () => {
	const pending = Promise.withResolvers<void>();
	const stat = fs.stat;
	const lookup = vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
		await pending.promise;
		return stat(...args);
	}) as typeof fs.stat);
	const controller = new AbortController();
	const messages: string[] = [];
	const tick = start(controller.signal, messages);
	const first = tick();
	await tick();
	controller.abort();
	pending.resolve();
	await first;
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(messages).toHaveLength(0);
});
