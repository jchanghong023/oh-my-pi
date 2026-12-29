/** Filesystem layout of the single per-user omp daemon. */
import { lstatSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { resolveCacheRoot } from "@oh-my-pi/pi-natives/offline-root";
import { getDaemonDir, hasFsCode, isCompanyOffline, isEacces, isEisdir, isEnoent } from "@oh-my-pi/pi-utils";
import { DAEMON_DEFAULT_DIR_ENV, DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "./protocol";

/** Runtime directory: explicit override, parent-resolved default, or this process's default. */
export function daemonDir(): string {
	return process.env[DAEMON_DIR_ENV] || process.env[DAEMON_DEFAULT_DIR_ENV] || getDaemonDir();
}

export class DaemonSocketUnavailableError extends Error {
	constructor() {
		super("OMP daemon socket path is too long and private shared memory is unavailable");
	}
}

function preferredEndpoint(dir: string, name: "daemon" | "touch", normal: string): string {
	const compact = ipcEndpoint(dir, name === "daemon" ? "d" : "t");
	if (path.dirname(compact) === dir) return compact;
	const shared = resolveCacheRoot(undefined, true);
	if (!shared) {
		if (!isCompanyOffline()) return normal;
		throw new DaemonSocketUnavailableError();
	}
	const id = Bun.CryptoHasher.hash("sha256", dir, "hex").slice(0, 32);
	return ipcEndpoint(shared, `${name}-${id}`);
}

function localEndpoint(name: "daemon" | "touch", bind: boolean): string {
	const dir = path.resolve(daemonDir());
	const normal = ipcEndpoint(dir, name);
	if (process.platform !== "linux" || path.dirname(normal) === dir) return normal;

	const preferred = preferredEndpoint(dir, name, normal);
	// An older daemon, or one started without shared memory, still owns the
	// original socket. Never select a leftover socket as a new bind address.
	if (
		!bind &&
		preferred !== normal &&
		!isCompanyOffline() &&
		!lstatSync(preferred, { throwIfNoEntry: false }) &&
		FileLock.isHeld(daemonLockPath()) &&
		lstatSync(normal, { throwIfNoEntry: false })?.isSocket()
	)
		return normal;
	return preferred;
}

export function usesRelocatedDaemonSocket(dir: string): boolean {
	return process.platform === "linux" && path.dirname(ipcEndpoint(dir, "daemon")) !== dir;
}

/** A miss at a relocated address is not proof that no coordinator is running. */
export function assertNoRelocatedDaemon(dir = path.resolve(daemonDir())): void {
	if (usesRelocatedDaemonSocket(dir) && FileLock.isHeld(daemonLockPath(dir))) {
		throw new Error("The omp daemon holds the runtime lock but its session broker is unreachable");
	}
}

/** Unix socket or Windows named pipe the daemon listens on. */
export function daemonEndpoint(bind = false): string {
	return localEndpoint("daemon", bind);
}

/** Local endpoint for the daemon's shared file-touch broker. */
export function daemonTouchEndpoint(bind = false): string {
	return localEndpoint("touch", bind);
}

/** The daemon's sqlite store. */
export function daemonDbPath(): string {
	return path.join(daemonDir(), "daemon.db");
}

/** Shared secret required in every hello (mode 0600). */
export function daemonTokenPath(): string {
	return path.join(daemonDir(), "token");
}

/** Single-instance lock held for the daemon's whole lifetime. */
export function daemonLockPath(dir = daemonDir()): string {
	return path.join(dir, "daemon.lock");
}

/**
 * Written by a daemon right before it releases the lock to re-exec itself:
 * `{ pid, startedAt }`. A daemon that wins the lock while that process is
 * still alive steps aside so the successor image can take the lock back.
 */
export function daemonHandoverPath(): string {
	return path.join(daemonDir(), "handover.json");
}

/**
 * Shared claim on launching the daemon (`launch.ts`): its mtime dates the
 * launch, its content names the launched daemon, which removes it once started.
 */
export function daemonLaunchClaimPath(): string {
	return path.join(daemonDir(), "launch.claim");
}

/** Last failed daemon start, read by clients to back off spawning (`start-failure.ts`). */
export function daemonStartFailurePath(): string {
	return path.join(daemonDir(), "start-failure.json");
}

/** Output logs of one unit. */
export function unitLogDir(id: string): string {
	return path.join(daemonDir(), "units", id);
}

/** Private state directory of one module kind. */
export function moduleStateDir(kind: string): string {
	return path.join(daemonDir(), "modules", kind);
}

/** Loopback TCP address from `OMP_DAEMON_TCP=host:port`; undefined when unset. Throws when malformed. */
export function daemonTcpAddress(): { host: string; port: number } | undefined {
	const raw = process.env[DAEMON_TCP_ENV]?.trim();
	if (!raw) return undefined;
	const colon = raw.lastIndexOf(":");
	if (colon <= 0) throw new Error(`${DAEMON_TCP_ENV} must be host:port, got ${raw}`);
	let host = raw.slice(0, colon);
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const port = Number.parseInt(raw.slice(colon + 1), 10);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) {
		throw new Error(`${DAEMON_TCP_ENV} has an invalid port: ${raw}`);
	}
	return { host, port };
}

/**
 * Canonicalize a project directory the same way every client does, so project
 * scopes agree across processes. Missing paths and permission-denied lookups
 * resolve without realpath instead of failing.
 */
export async function canonicalProjectDir(projectDir: string): Promise<string> {
	const resolved = path.resolve(projectDir);
	try {
		return await fs.realpath(resolved);
	} catch (error) {
		if (isEnoent(error) || isEisdir(error) || isEacces(error) || hasFsCode(error, "EPERM")) return resolved;
		throw error;
	}
}
