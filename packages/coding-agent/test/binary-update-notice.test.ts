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
	watchBinaryUpdate(signal, message => messages.push(message));
	const [tick, delay] = interval.mock.calls[0]!;
	expect(delay).toBe(300_000);
	return tick;
}

it.skipIf(process.platform !== "linux")(
	"waits through removal and repeats the notice for an identical replacement",
	async () => {
		await using dir = await TempDir.create("omp-notice-");
		const file = dir.join("omp");
		const running = dir.join(".nfs-old");
		await fs.writeFile(file, "same bytes", { mode: 0o755 });
		await fs.link(file, running);
		const stat = fs.stat;
		const lookup = vi.spyOn(fs, "stat").mockImplementation(((...args: Parameters<typeof fs.stat>) => {
			if (args[0] === "/proc/self/exe") args[0] = running;
			else if (args[0] === process.execPath) args[0] = file;
			return stat(...args);
		}) as typeof fs.stat);
		const controller = new AbortController();
		const messages: string[] = [];
		try {
			const tick = start(controller.signal, messages);
			expect(lookup).not.toHaveBeenCalled();
			await tick();
			expect(messages).toHaveLength(0);
			await fs.unlink(file);
			await tick();
			expect(messages[0]).toContain("暂勿退出");
			await fs.copyFile(running, file);
			await tick();
			await tick();
			expect(messages).toHaveLength(3);
			expect(messages[1]).toContain("/resume");
			expect(messages[2]).toBe(messages[1]);
		} finally {
			controller.abort();
		}
	},
);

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
