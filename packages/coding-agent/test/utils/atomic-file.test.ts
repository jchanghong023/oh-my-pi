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

	it("publishes once when the destination vanished before the move-aside", async () => {
		const tempPath = await stagedFile("replacement");
		const targetPath = path.join(path.dirname(tempPath), "target.txt");
		await fs.writeFile(targetPath, "original");
		const realRename = fsNode.promises.rename.bind(fsNode.promises);
		const calls: Array<[string, string]> = [];
		vi.spyOn(fsNode.promises, "rename").mockImplementation(async (source, target) => {
			calls.push([String(source), String(target)]);
			if (calls.length === 1) throw fsError("injected replacement denial", "EPERM");
			if (calls.length === 2) {
				await fs.rm(targetPath, { force: true });
				throw fsError("destination vanished", "ENOENT");
			}
			await realRename(source, target);
		});

		await replaceFileAtomically(tempPath, targetPath);

		expect(calls).toHaveLength(3);
		expect(calls[1][0]).toBe(targetPath);
		expect(calls[1][1]).toContain(`${targetPath}.`);
		expect(calls[2]).toEqual([tempPath, targetPath]);
		expect(await fs.readFile(targetPath, "utf8")).toBe("replacement");
	});

	it("preserves the real ENOENT when publishing finds the staged source missing", async () => {
		const tempPath = await stagedFile("replacement");
		const targetPath = path.join(path.dirname(tempPath), "target.txt");
		await fs.writeFile(targetPath, "original");
		const realRename = fsNode.promises.rename.bind(fsNode.promises);
		const calls: Array<[string, string]> = [];
		vi.spyOn(fsNode.promises, "rename").mockImplementation(async (source, target) => {
			calls.push([String(source), String(target)]);
			if (calls.length === 1) throw fsError("injected replacement denial", "EPERM");
			if (calls.length === 2) {
				// The destination vanished, and the staged source disappears before
				// the single publish attempt. The rename then fails for real.
				await fs.rm(tempPath, { force: true });
				throw fsError("destination vanished", "ENOENT");
			}
			await realRename(source, target);
		});

		let error: NodeJS.ErrnoException | undefined;
		try {
			await replaceFileAtomically(tempPath, targetPath);
		} catch (caught) {
			error = caught as NodeJS.ErrnoException;
		}

		if (!error) throw new Error("expected replaceFileAtomically to reject");
		expect(error.code).toBe("ENOENT");
		expect(error.message).toContain(tempPath);
		expect(error.message).toContain(targetPath);
		expect(error.message).not.toContain("destination disappeared during atomic replacement");
		expect(calls).toHaveLength(3);
		expect(await fs.readFile(targetPath, "utf8")).toBe("original");
	});
});
