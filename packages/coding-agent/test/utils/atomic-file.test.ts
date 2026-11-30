import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsNode from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { replaceFileAtomically } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";

function fsError(message: string, code: string): Error {
	return Object.assign(new Error(message), { code });
}

// The vanished-destination path is only reached after a Windows EPERM/EEXIST
// replacement denial, so it cannot run on other platforms.
describe.skipIf(process.platform !== "win32")("replaceFileAtomically vanished destination", () => {
	const dirs: string[] = [];

	async function stagedFile(content: string): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-atomic-file-"));
		dirs.push(dir);
		const filePath = path.join(dir, "staged.tmp");
		await fs.writeFile(filePath, content);
		return filePath;
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	it("retries publishing until the destination stays absent", async () => {
		const tempPath = await stagedFile("replacement");
		const targetPath = path.join(path.dirname(tempPath), "target.txt");
		const realRename = fsNode.promises.rename.bind(fsNode.promises);
		const calls: Array<[string, string]> = [];
		vi.spyOn(fsNode.promises, "rename").mockImplementation(async (source, target) => {
			calls.push([String(source), String(target)]);
			if (calls.length === 1) throw fsError("injected replacement denial", "EPERM");
			if (calls.length === 2) throw fsError("destination vanished", "ENOENT");
			if (calls.length === 3) throw fsError("destination still absent", "ENOENT");
			await realRename(source, target);
		});

		await replaceFileAtomically(tempPath, targetPath);

		expect(calls).toHaveLength(4);
		expect(calls[2]).toEqual([tempPath, targetPath]);
		expect(calls[3]).toEqual([tempPath, targetPath]);
		expect(await fs.readFile(targetPath, "utf8")).toBe("replacement");
	});

	it("reports the target path and original cause when the destination never returns", async () => {
		const tempPath = await stagedFile("replacement");
		const targetPath = path.join(path.dirname(tempPath), "target.txt");
		let calls = 0;
		vi.spyOn(fsNode.promises, "rename").mockImplementation(async () => {
			calls++;
			if (calls === 1) throw fsError("injected replacement denial", "EPERM");
			throw fsError("destination vanished", "ENOENT");
		});
		// The retry budget is wall-clock based; advance it without waiting.
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.spyOn(Bun, "sleep").mockImplementation(async (ms: number | Date) => {
			now += Number(ms);
		});

		let error: Error | undefined;
		try {
			await replaceFileAtomically(tempPath, targetPath);
		} catch (caught) {
			error = caught as Error;
		}

		if (!error) throw new Error("expected replaceFileAtomically to reject");
		expect(error.message).toContain(
			`Cannot publish ${targetPath}: the destination disappeared during atomic replacement`,
		);
		expect(error.message).toContain("injected replacement denial");
		expect((error.cause as Error).message).toBe("injected replacement denial");
		expect(calls).toBeGreaterThan(2);
		expect(await fs.readdir(path.dirname(tempPath))).toEqual(["staged.tmp"]);
	});
});
