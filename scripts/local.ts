#!/usr/bin/env bun

import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { replaceFileAtomically } from "../packages/coding-agent/src/utils/atomic-file";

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
		await fs.copyFile(output, candidate, constants.COPYFILE_EXCL);
		candidateCreated = true;
		await checkExistingTarget(target);
		// Publish over a running image without stopping it; failures restore the
		// previous executable instead of leaving the install broken.
		await replaceFileAtomically(candidate, target);
		candidateCreated = false;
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
