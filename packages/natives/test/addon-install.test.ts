import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, it } from "bun:test";
import { verifyHostAddonLoads } from "../../../scripts/bazel-natives";
import { cleanupStaleTemps, installBinary } from "../scripts/addon-install";
import { failureOf, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

it("preserves recovery copies through failure and only sweeps the reinstalled variant", async () => {
	const dir = tempDir();
	const dest = path.join(dir, "pi_natives.win32-x64-modern.node");
	const otherDest = path.join(dir, "pi_natives.win32-x64-baseline.node");
	const otherBackup = `${otherDest}.old.123.456`;
	const src = path.join(dir, "built-addon.node");
	await fs.writeFile(dest, "previous modern addon");
	await fs.writeFile(otherBackup, "baseline recovery addon");
	await fs.writeFile(src, "new modern addon");

	const moved: { path?: string } = {};
	const failedInstall = await failureOf(
		installBinary(src, dest, {
			platform: "win32",
			async replace() {
				throw Object.assign(new Error("addon is mapped"), { code: "EBUSY" });
			},
			async rename(from, to) {
				if (typeof to === "string" && from === dest && to.startsWith(`${dest}.old.`)) {
					await fs.rename(from, to);
					moved.path = to;
					return;
				}
				if (to === dest) {
					throw new Error(from === moved.path ? "rollback denied" : "replacement denied");
				}
				await fs.rename(from, to);
			},
		}),
	);
	const recoveryPath = moved.path;
	if (!(failedInstall instanceof Error) || !recoveryPath) {
		throw new Error("Expected a failed install with an addon moved aside", { cause: failedInstall });
	}
	expect(failedInstall.message).toContain(recoveryPath);
	await expect(fs.readFile(recoveryPath, "utf8")).resolves.toBe("previous modern addon");
	await expect(fs.stat(dest)).rejects.toMatchObject({ code: "ENOENT" });

	// A new build sweeps staging files even if compilation never reaches installation.
	const staleTemp = `${dest}.tmp.123`;
	await fs.writeFile(staleTemp, "discarded staging bytes");
	await cleanupStaleTemps(dir);
	await expect(fs.stat(staleTemp)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.readFile(recoveryPath, "utf8")).resolves.toBe("previous modern addon");

	// Merely finding a canonical file is not proof that this retry installed it.
	await fs.writeFile(dest, "unverified modern addon");
	await cleanupStaleTemps(dir);
	await expect(
		installBinary(src, dest, {
			platform: "win32",
			rename: fs.rename,
			async replace() {
				throw new Error("retry replacement denied");
			},
		}),
	).rejects.toThrow("retry replacement denied");
	await expect(fs.readFile(dest, "utf8")).resolves.toBe("unverified modern addon");
	await expect(fs.readFile(recoveryPath, "utf8")).resolves.toBe("previous modern addon");

	await installBinary(src, dest);
	await expect(verifyHostAddonLoads(dest)).rejects.toThrow("cannot be loaded");
	await expect(fs.readFile(recoveryPath, "utf8")).resolves.toBe("previous modern addon");

	const cleanupBackups = await installBinary(src, dest);
	await expect(fs.readFile(dest, "utf8")).resolves.toBe("new modern addon");
	await cleanupBackups();
	await expect(fs.stat(recoveryPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.readFile(otherBackup, "utf8")).resolves.toBe("baseline recovery addon");
}, 10_000);

it("leaves recovery copies created by another build during publication", async () => {
	const dir = tempDir();
	const dest = path.join(dir, "pi_natives.win32-x64-modern.node");
	const previousBackup = `${dest}.old.123.456`;
	const concurrentBackup = `${dest}.old.234.567`;
	const src = path.join(dir, "built-addon.node");
	await fs.writeFile(src, "new addon");
	await fs.writeFile(previousBackup, "previous build's recovery addon");

	const cleanupBackups = await installBinary(src, dest, {
		platform: "win32",
		rename: fs.rename,
		async replace(from, to) {
			await fs.writeFile(concurrentBackup, "another build's recovery addon");
			await fs.rename(from, to);
		},
	});

	await cleanupBackups();
	await expect(fs.readFile(dest, "utf8")).resolves.toBe("new addon");
	await expect(fs.stat(previousBackup)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.readFile(concurrentBackup, "utf8")).resolves.toBe("another build's recovery addon");
});
