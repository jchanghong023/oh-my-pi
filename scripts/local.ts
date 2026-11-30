#!/usr/bin/env bun

import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");

async function run(command: string[], env: NodeJS.ProcessEnv): Promise<void> {
	const child = Bun.spawn(command, { cwd: repoRoot, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await child.exited;
	if (code !== 0) throw new Error(`${command[0]} failed with exit code ${code}`);
}

async function checkExistingTarget(target: string): Promise<void> {
	let stat: Stats;
	try {
		stat = await fs.lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to replace a non-regular file: ${target}`);
}

/**
 * Remove asides left by earlier local installs once their image exited. A
 * still-mapped image cannot be unlinked yet; the next run sweeps it.
 */
async function sweepStaleAsides(target: string): Promise<void> {
	const dir = path.dirname(target);
	const prefix = `${path.basename(target)}.old.`;
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const entry of entries) {
		if (!entry.startsWith(prefix) || !/^\d+-\d+$/.test(entry.slice(prefix.length))) continue;
		await fs.unlink(path.join(dir, entry)).catch(error => {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "EPERM" || code === "EACCES" || code === "EBUSY") return;
			console.warn(`Could not remove previous omp image ${entry}: ${error}`);
		});
	}
}

async function main(): Promise<void> {
	const started = performance.now();
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error("Local installation is supported only on Windows x64.");
	}
	const installDir =
		process.env.PI_INSTALL_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "omp"));
	if (!installDir) throw new Error("Set PI_INSTALL_DIR or LOCALAPPDATA to choose an install directory.");
	const target = path.resolve(installDir, "omp.exe");
	const candidate = path.join(path.dirname(target), `.omp.local.${randomUUID()}.exe`);
	let candidateCreated = false;
	try {
		await checkExistingTarget(target);

		const output = path.join(repoRoot, "packages", "coding-agent", "dist", "omp.exe");
		if (target.toLowerCase() === output.toLowerCase()) {
			throw new Error(`Install target must not be the build output: ${target}`);
		}
		// A junction or hard link can make distinct paths refer to the same file.
		try {
			const [targetReal, outputReal, targetStat, outputStat] = await Promise.all([
				fs.realpath(target),
				fs.realpath(output),
				fs.stat(target),
				fs.stat(output),
			]);
			if (
				targetReal.toLowerCase() === outputReal.toLowerCase() ||
				(targetStat.ino !== 0 && targetStat.dev === outputStat.dev && targetStat.ino === outputStat.ino)
			) {
				throw new Error(`Install target must not be the build output: ${target}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		// Empty overrides select the host defaults without letting Bun reload them from .env.
		const buildEnv: NodeJS.ProcessEnv = { ...process.env, CROSS_TARGET: "", BUN_COMPILE_EXECUTABLE_PATH: "" };
		console.log(`Building the native addon for ${process.platform}-${process.arch}...`);
		await run([process.execPath, "scripts/bazel-natives.ts", "host", "--dest", "packages/natives/native"], buildEnv);
		console.log("Building the local executable...");
		await run([process.execPath, "packages/coding-agent/scripts/build-binary.ts"], buildEnv);

		console.log("Installing the local executable...");
		await fs.mkdir(path.dirname(target), { recursive: true });
		const installedPath = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
		await sweepStaleAsides(target);
		await fs.copyFile(output, candidate, constants.COPYFILE_EXCL);
		candidateCreated = true;
		await checkExistingTarget(target);
		// Loaded here instead of at the top: `atomic-file` pulls the pi-utils barrel,
		// whose eager re-exports (file-lock, sqlite, ptree, ...) map the natives
		// addon. A top-level import would lock the addon this run is about to replace.
		const { replaceFileWithAside } = await import("../packages/coding-agent/src/utils/atomic-file");
		// Publish over a running image without stopping it: the old executable is
		// moved aside and restored if the new one cannot be published.
		const aside = `${target}.old.${process.pid}-${Date.now()}`;
		const { usedAside } = await replaceFileWithAside(candidate, target, aside);
		candidateCreated = false;
		if (usedAside) {
			await fs.unlink(aside).catch(error => {
				console.warn(
					`The previous omp image is still in use and stays at ${aside}; the next local install removes it (${error}).`,
				);
			});
		}
		console.log(
			`Installed omp to ${installedPath} (total elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s)`,
		);
	} finally {
		if (candidateCreated) {
			await fs.unlink(candidate).catch(error => console.warn(`Could not remove candidate ${candidate}: ${error}`));
		}
	}
}

await main();
