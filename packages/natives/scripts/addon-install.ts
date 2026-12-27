import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isFsError, pathExists } from "@oh-my-pi/pi-utils/fs-error";
import { removeWithRetries } from "@oh-my-pi/pi-utils/temp";

export async function cleanupStaleTemps(dir: string): Promise<void> {
	const entries = await fs.readdir(dir);
	for (const entry of entries) {
		// An old copy may be the only recoverable addon until this variant is reinstalled.
		if (entry.includes(".old.")) continue;
		if (entry.includes(".tmp.") || entry.includes(".new.")) {
			await fs.unlink(path.join(dir, entry)).catch(() => {});
		}
	}
}

interface AddonInstallHost {
	platform: NodeJS.Platform;
	rename: typeof fs.rename;
}

const localHost: AddonInstallHost = { platform: process.platform, rename: fs.rename };

// A freshly built addon replaces a file that a dev CLI, test worker, or gate run
// may still have mapped. Windows refuses to delete a loaded image, so retry the
// replacement briefly (holders are usually short-lived), then move the locked
// file aside instead of failing the whole build.
const REPLACE_RETRY_BUDGET_MS = 2_000;
const REPLACE_RETRY_INITIAL_MS = 10;
const REPLACE_RETRY_MAX_MS = 250;

function isWindowsLockError(err: unknown, platform: NodeJS.Platform): boolean {
	if (platform !== "win32" || !isFsError(err)) return false;
	return err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES";
}

async function replaceWithRetries(tempPath: string, dest: string, host: AddonInstallHost): Promise<void> {
	const deadline = Date.now() + REPLACE_RETRY_BUDGET_MS;
	for (let attempt = 0; ; attempt++) {
		try {
			await host.rename(tempPath, dest);
			return;
		} catch (err) {
			if (!isWindowsLockError(err, host.platform)) throw err;
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw err;
			await Bun.sleep(Math.min(remaining, REPLACE_RETRY_MAX_MS, REPLACE_RETRY_INITIAL_MS * 2 ** attempt));
		}
	}
}

async function publishBinary(tempPath: string, dest: string, host: AddonInstallHost): Promise<string | undefined> {
	const filename = path.basename(dest);
	try {
		// Atomic rename leaves the old inode available to readers on Linux/macOS.
		await replaceWithRetries(tempPath, dest, host);
		return;
	} catch (replaceErr) {
		if (!isWindowsLockError(replaceErr, host.platform)) {
			throw new Error(`Failed to install ${filename}: ${(replaceErr as Error).message}`);
		}
	}

	const asidePath = `${dest}.old.${process.pid}.${Date.now()}`;
	let movedAside = false;
	try {
		await host.rename(dest, asidePath);
		movedAside = true;
	} catch (asideErr) {
		if (!isEnoent(asideErr)) {
			throw new Error(
				`Cannot replace ${filename} (file may be in use - close any running processes): ${(asideErr as Error).message}`,
			);
		}
	}
	try {
		await host.rename(tempPath, dest);
	} catch (installErr) {
		const message = `Failed to install ${filename}: ${(installErr as Error).message}`;
		if (movedAside) {
			try {
				await host.rename(asidePath, dest);
			} catch (restoreErr) {
				throw new Error(
					`${message}. Could not restore the previous addon (${(restoreErr as Error).message}); it remains at ${asidePath}`,
				);
			}
		}
		throw new Error(message);
	}
	return movedAside ? asidePath : undefined;
}

async function findOldBackups(dest: string): Promise<string[]> {
	const dir = path.dirname(dest);
	const prefix = `${path.basename(dest)}.old.`;
	const backups: string[] = [];
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		if (entry.isFile() && entry.name.startsWith(prefix)) backups.push(path.join(dir, entry.name));
	}
	return backups;
}

/** Returns cleanup for this replacement. Invoke it only after the installed addon passes verification. */
export async function installBinary(
	src: string,
	dest: string,
	host: AddonInstallHost = localHost,
): Promise<() => Promise<void>> {
	const tempPath = `${dest}.tmp.${process.pid}`;
	await fs.copyFile(src, tempPath);

	// Snapshot before publication so we don't sweep backups made by another build afterward.
	const backups: string[] = await findOldBackups(dest).catch(error => {
		console.warn(`Could not list previous native addon copies for ${dest}: ${error}`);
		return [];
	});
	try {
		const asidePath = await publishBinary(tempPath, dest, host);
		if (asidePath) backups.push(asidePath);
	} catch (err) {
		await fs.unlink(tempPath).catch(() => {});
		throw err;
	}

	return async () => {
		for (const backupPath of backups) {
			await removeWithRetries(backupPath).catch(() => {});
			// Bun may report successful removal of a mapped addon without deleting it.
			if (await pathExists(backupPath).catch(() => true)) {
				console.warn(
					`Could not remove the previous addon at ${backupPath}; cleanup will retry after a successful replacement of ${dest}.`,
				);
			}
		}
	};
}
