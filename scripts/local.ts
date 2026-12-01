#!/usr/bin/env bun

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { replaceFileWithAside } from "../packages/coding-agent/src/utils/atomic-file";

const repoRoot = path.resolve(import.meta.dir, "..");

async function run(command: string[], env: NodeJS.ProcessEnv): Promise<void> {
	const child = Bun.spawn(command, { cwd: repoRoot, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await child.exited;
	if (code !== 0) throw new Error(`${command[0]} failed with exit code ${code}`);
}

function allowMissing(error: unknown): undefined {
	if (!isEnoent(error)) throw error;
}

async function realEntryPath(file: string): Promise<string> {
	return path.join(await fs.realpath(path.dirname(file)), path.basename(file));
}

async function checkInstallTarget(target: string, output: string): Promise<void> {
	const samePath = target.toLowerCase() === output.toLowerCase();
	if (samePath) throw new Error(`Install target must not be the build output: ${target}`);

	const targetStat = await fs.lstat(target, { bigint: true }).catch(allowMissing);
	if (targetStat && !targetStat.isFile()) throw new Error(`Refusing to replace a non-regular file: ${target}`);
	// Resolve both parent paths even if omp.exe has not been built yet. A junction
	// can alias the output path and a hard link can alias an already built file.
	const [targetEntry, outputEntry, outputStat] = await Promise.all([
		realEntryPath(target).catch(allowMissing),
		realEntryPath(output).catch(allowMissing),
		fs.stat(output, { bigint: true }).catch(allowMissing),
	]);
	const sameEntry = targetEntry !== undefined && targetEntry.toLowerCase() === outputEntry?.toLowerCase();
	const sameFile =
		targetStat &&
		outputStat &&
		targetStat.ino !== 0n &&
		targetStat.ino === outputStat.ino &&
		targetStat.dev === outputStat.dev;
	if (sameEntry || sameFile) throw new Error(`Install target must not be the build output: ${target}`);
}

/**
 * Sweep only copies whose replacements were published successfully. An aside
 * without its commit marker may be the only copy left after a failed rollback.
 */
async function sweepStaleAsides(target: string): Promise<void> {
	const dir = path.dirname(target);
	const prefix = `${path.basename(target)}.old.`;
	const suffix = ".committed";
	const entries = await fs.readdir(dir);
	for (const entry of entries) {
		if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) continue;
		const id = entry.slice(prefix.length, -suffix.length);
		if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) continue;
		const aside = path.join(dir, `${prefix}${id}`);
		try {
			await fs.unlink(aside).catch(allowMissing);
			await fs.unlink(path.join(dir, entry)).catch(allowMissing);
		} catch (error) {
			console.warn(`Could not clean up the previous omp image at ${aside} (${error}).`);
		}
	}
}

export async function publishLocalExecutable(output: string, target: string): Promise<string> {
	await fs.mkdir(path.dirname(target), { recursive: true });
	const installedPath = await realEntryPath(target);
	await checkInstallTarget(installedPath, output);

	const candidate = path.join(path.dirname(installedPath), `.omp.local.${randomUUID()}.exe`);
	const aside = `${installedPath}.old.${randomUUID()}`;
	await fs.copyFile(output, candidate, constants.COPYFILE_EXCL);
	try {
		await checkInstallTarget(installedPath, output);
		const { usedAside } = await replaceFileWithAside(candidate, installedPath, aside);
		if (usedAside) {
			await fs.writeFile(`${aside}.committed`, "", { flag: "wx" }).catch(error => {
				console.warn(`The previous omp image remains at ${aside} (${error}).`);
			});
		}
		await sweepStaleAsides(installedPath).catch(error => {
			console.warn(`Could not remove a previous omp image (${error}).`);
		});
	} finally {
		await fs.unlink(candidate).catch(error => {
			if (!isEnoent(error)) console.warn(`Could not remove candidate ${candidate}: ${error}`);
		});
	}
	return installedPath;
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
	const output = path.join(repoRoot, "packages", "coding-agent", "dist", "omp.exe");
	await checkInstallTarget(target, output);

	// Empty overrides select the host defaults without letting Bun reload them from .env.
	const buildEnv: NodeJS.ProcessEnv = { ...process.env, CROSS_TARGET: "", BUN_COMPILE_EXECUTABLE_PATH: "" };
	console.log(`Building the native addon for ${process.platform}-${process.arch}...`);
	await run([process.execPath, "scripts/bazel-natives.ts", "host", "--dest", "packages/natives/native"], buildEnv);
	console.log("Building the local executable...");
	await run([process.execPath, "packages/coding-agent/scripts/build-binary.ts"], buildEnv);

	console.log("Installing the local executable...");
	const installedPath = await publishLocalExecutable(output, target);
	console.log(
		`Installed omp to ${installedPath} (total elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s)`,
	);
}

if (import.meta.main) await main();
