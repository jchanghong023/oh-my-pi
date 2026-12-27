import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	isIntranetStorageError,
	localDay,
	type LogService,
	type RegisteredLogSession,
	runtimeLogFilename,
	type RuntimeLogPaths,
	type RuntimeLogSource,
	runtimeLogPaths,
} from "../dirs";
import type { LogLevel, RuntimeLogRecord } from "../logger";
import { isPidAlive } from "../pid";

const MiB = 1024 * 1024;
const MAX_BATCH_BYTES = 10 * MiB;
const MAX_FILE_BYTES = 20 * MiB;
const MAX_LANE_BYTES = 20 * MiB;
// Reserve capacity for higher levels even if an already-started write hangs.
const QUEUE_LIMIT = { debug: 20 * MiB, info: 25 * MiB, warn: 35 * MiB, error: 40 * MiB };
const LEVELS = ["debug", "info", "warn", "error"] as const;
const NEWLINE = 10;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const ROTATION_HOST = Bun.hash(os.hostname()).toString(16);
const ROTATION_TEMP =
	/^(?:debug|info|warn|error)_(?:omp|daemon)\.log\.rotate-([0-9a-f]+)-(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;

interface QueuedRecord {
	line: string;
	bytes: number;
	onFailure: () => void;
}

interface Lane {
	level: LogLevel;
	pending: QueuedRecord[];
	bytes: number;
	work: Promise<void>;
}

function errno(message: string, code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

/** Keep the diagnostic identity even when arbitrary context is too large to keep. */
function truncateRecord({ level, line }: RuntimeLogRecord): string {
	const original = JSON.parse(line) as Record<string, unknown>;
	const { timestamp, pid, sessionId, message } = original;
	const entry = {
		timestamp: typeof timestamp === "string" ? timestamp.slice(0, 128) : undefined,
		level,
		pid: typeof pid === "number" ? pid : undefined,
		sessionId: typeof sessionId === "string" ? sessionId.slice(0, 1024) : undefined,
		message: "",
		truncated: true,
	};
	if (typeof message === "string") {
		// Leave room even for control characters that need six JSON bytes each.
		let end = Math.min(message.length, 64 * 1024);
		const previous = message.charCodeAt(end - 1);
		if (end < message.length && previous >= 0xd800 && previous <= 0xdbff) end--;
		entry.message = message.slice(0, end);
	}
	return JSON.stringify(entry);
}

async function readExactly(file: fs.FileHandle, buffer: Buffer, start: number): Promise<void> {
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
		if (bytesRead === 0) throw errno("Log tail ended during read", "EIO");
		offset += bytesRead;
	}
}

async function writeExactly(
	file: fs.FileHandle,
	buffer: Buffer,
	position: number,
	advance?: (bytes: number) => void,
): Promise<void> {
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset, position + offset);
		if (bytesWritten === 0) throw errno("Log write made no progress", "EIO");
		offset += bytesWritten;
		advance?.(offset);
	}
}

/** Recover an incomplete final record if the previous daemon died mid-append. */
async function completeSize(file: fs.FileHandle, size: number): Promise<number> {
	if (size === 0) return 0;
	const last = Buffer.allocUnsafe(1);
	await readExactly(file, last, size - 1);
	if (last[0] === NEWLINE) return size;
	const tail = Buffer.allocUnsafe(Math.min(size, MAX_BATCH_BYTES));
	await readExactly(file, tail, size - tail.length);
	const newline = tail.lastIndexOf(NEWLINE);
	return newline === -1 ? 0 : size - tail.length + newline + 1;
}

async function retainedTail(file: fs.FileHandle, size: number): Promise<Buffer> {
	const start = Math.max(0, size - MAX_BATCH_BYTES - 1);
	const tail = Buffer.allocUnsafe(size - start);
	await readExactly(file, tail, start);
	if (size <= MAX_BATCH_BYTES) return tail;
	return tail.subarray(tail.indexOf(NEWLINE) + 1);
}

async function replaceFile(filename: string, retained: Buffer, batch: Buffer): Promise<void> {
	const temp = `${filename}.rotate-${ROTATION_HOST}-${process.pid}-${crypto.randomUUID()}.tmp`;
	const file = await fs.open(temp, "wx", 0o600);
	try {
		try {
			await writeExactly(file, retained, 0);
			await writeExactly(file, batch, retained.length);
		} finally {
			await file.close();
		}
		await fs.rename(temp, filename);
	} catch (error) {
		await fs.unlink(temp).catch(() => {});
		throw error;
	}
}

async function appendBatch(filename: string, batch: Buffer, progress: { committed: number }): Promise<void> {
	// Without O_NOFOLLOW, reject links before open and use exclusive creation
	// if the file is missing, so a dangling link cannot redirect creation.
	const current = NO_FOLLOW
		? undefined
		: await fs.lstat(filename).catch(error => {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			});
	if (current && !current.isFile()) throw errno("Runtime log is not a regular file", "ELOOP");
	const create = NO_FOLLOW ? constants.O_CREAT : current ? 0 : constants.O_CREAT | constants.O_EXCL;
	const file = await fs.open(filename, constants.O_RDWR | create | NO_FOLLOW | (constants.O_NONBLOCK ?? 0), 0o600);
	let retained: Buffer;
	try {
		const stat = await file.stat();
		if (!stat.isFile() || (current && (stat.ino !== current.ino || stat.dev !== current.dev))) {
			throw errno("Runtime log is not the expected regular file", "ELOOP");
		}
		const size = await completeSize(file, stat.size);
		const room = MAX_FILE_BYTES - size;
		const fitting = batch.length <= room ? batch.length : room > 0 ? batch.lastIndexOf(NEWLINE, room - 1) + 1 : 0;
		if (size !== stat.size) await file.truncate(size);
		if (fitting > 0) {
			let written = 0;
			try {
				await writeExactly(file, batch.subarray(0, fitting), size, offset => {
					written = offset;
				});
				progress.committed = written;
			} catch (error) {
				progress.committed = written === 0 ? 0 : batch.lastIndexOf(NEWLINE, written - 1) + 1;
				// If this disk can still be written, leave no dangling partial line.
				// Otherwise a later successful open repairs it before appending.
				if (progress.committed !== written) await file.truncate(size + progress.committed).catch(() => {});
				throw error;
			}
		}
		if (fitting === batch.length) return;
		// Retain the tail as it exists immediately before the first overflowing
		// record. The rest of the batch fits after that single rotation.
		retained = await retainedTail(file, size + fitting);
	} finally {
		await file.close();
	}
	// Close the source handle before replacing it (also required on Windows).
	await replaceFile(filename, retained, batch.subarray(progress.committed));
	progress.committed = batch.length;
}

const PROCESS_LOG = /^omp\.\d{4}-\d{2}-\d{2}\.(\d+)\.log(?:\.\d+)?$/;
const PROCESS_AUDIT = /^\.omp\.(\d+)-audit\.json$/;
const SHARED_LOG = /^omp\.(\d{4}-\d{2}-\d{2})\.log(?:\.\d+)?(?:\.gz)?$/;
const SHARED_AUDIT = /^\.[0-9a-f]{8,}-audit\.json$/;

export function isLegacyRuntimeLog(name: string): boolean {
	return PROCESS_LOG.test(name) || SHARED_LOG.test(name);
}

async function prepareExistingLogs(directory: string): Promise<void> {
	// Shared, PID-less files from the winston era have no owner to probe. Keep
	// the old conservative five-local-day window for these files and audits.
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - 4);
	cutoff.setHours(0, 0, 0, 0);
	const cutoffDay = localDay(cutoff);
	const archive = path.join(path.dirname(directory), "logs-legacy");
	let prepared = false;
	for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const name = entry.name;
		const rotation = ROTATION_TEMP.exec(name);
		if (rotation) {
			const pid = Number(rotation[2]);
			// Shared storage can also hold active rotations from other hosts or
			// daemon instances. Reclaim only confirmed dead local owners.
			if (rotation[1] === ROTATION_HOST && pid > 0 && pid <= 0x7fffffff && !isPidAlive(pid)) {
				await fs.unlink(path.join(directory, name)).catch(() => {});
			}
			continue;
		}
		const owner = PROCESS_LOG.exec(name) ?? PROCESS_AUDIT.exec(name);
		const day = SHARED_LOG.exec(name)?.[1];
		const pid = owner ? Number(owner[1]) : undefined;
		if (pid !== undefined) {
			if (pid <= 0 || pid > 0x7fffffff || isPidAlive(pid)) continue;
		} else if (day ? day >= cutoffDay : !SHARED_AUDIT.test(name)) continue;
		const file = path.join(directory, name);
		try {
			const before = await fs.lstat(file);
			if (!before.isFile() || (pid === undefined && before.mtimeMs >= cutoff.getTime())) continue;
			if (!prepared) {
				await fs.mkdir(archive, { mode: 0o700 }).catch(error => {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				});
				if (!(await fs.lstat(archive)).isDirectory()) return;
				prepared = true;
			}
			const moved = path.join(archive, name);
			// link is exclusive: neither concurrent migration nor a previous archive
			// can be overwritten. If the source changes, err on the side of leaving it.
			try {
				await fs.link(file, moved);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				// An earlier attempt may have linked the archive but failed to unlink the source.
				const archived = await fs.lstat(moved);
				if (!archived.isFile() || archived.ino !== before.ino || archived.dev !== before.dev) continue;
			}
			const after = await fs.lstat(file);
			if (
				after.dev === before.dev &&
				after.ino === before.ino &&
				after.size === before.size &&
				after.mtimeMs === before.mtimeMs &&
				(pid === undefined || !isPidAlive(pid))
			) {
				await fs.unlink(file);
			} else {
				await fs.unlink(moved);
			}
		} catch {
			// Migration is best-effort. Leave any unmovable source in place.
		}
	}
}

/** Daemon-owned asynchronous writer; no runtime caller awaits storage. */
export class RuntimeLogFiles {
	readonly #lanes = new Map<string, Lane>();
	readonly #pending = { debug: new Set<Lane>(), info: new Set<Lane>(), warn: new Set<Lane>(), error: new Set<Lane>() };
	readonly #files = new Map<string, Promise<void>>();
	readonly #fallbacks = new Map<string, string>();
	readonly #paths = new Map<string, Promise<RuntimeLogPaths>>();
	readonly #prepared = new Set<string>();
	readonly #migrationStarted = new Set<string>();
	readonly #migrations = new Set<Promise<void>>();
	#bytes = 0;

	write(
		source: RuntimeLogSource,
		service: LogService,
		records: readonly RuntimeLogRecord[],
		onFailure: () => void,
		registeredSession?: RegisteredLogSession,
	): void {
		for (const record of records) {
			const { level } = record;
			const filename = runtimeLogFilename(level, service);
			const session = level === "error" ? registeredSession : undefined;
			const key = `${source.profile ?? ""}/${source.offline}/${filename}/${session?.digest ?? ""}`;
			let lane = this.#lanes.get(key);
			let { line } = record;
			let bytes = Buffer.byteLength(line) + 1;
			if (bytes > MAX_BATCH_BYTES) {
				line = truncateRecord(record);
				bytes = Buffer.byteLength(line) + 1;
			}
			if ((lane?.bytes ?? 0) + bytes > MAX_LANE_BYTES || !this.#reserve(level, bytes)) continue;
			if (!lane) {
				const work = Promise.resolve().then(() => this.#run(source, key, filename, session));
				lane = { level, pending: [], bytes: 0, work };
				this.#lanes.set(key, lane);
			}
			lane.pending.push({ line, bytes, onFailure });
			lane.bytes += bytes;
			this.#bytes += bytes;
			this.#pending[level].add(lane);
		}
	}

	/** Wait for queued work and opportunistic migration; for tests and controlled shutdown only. */
	async drain(): Promise<void> {
		while (this.#lanes.size || this.#migrations.size) {
			await Promise.all([...Array.from(this.#lanes.values(), lane => lane.work), ...this.#migrations]);
		}
	}

	#reserve(level: LogLevel, bytes: number): boolean {
		for (const lower of LEVELS) {
			if (lower === level || this.#bytes + bytes <= QUEUE_LIMIT[level]) break;
			const pending = this.#pending[lower];
			for (const lane of pending) {
				while (lane.pending.length && this.#bytes + bytes > QUEUE_LIMIT[level]) {
					this.#release(lane, lane.pending.pop()!.bytes);
				}
				if (lane.pending.length === 0) pending.delete(lane);
				if (this.#bytes + bytes <= QUEUE_LIMIT[level]) return true;
			}
		}
		return this.#bytes + bytes <= QUEUE_LIMIT[level];
	}

	#release(lane: Lane, bytes: number): void {
		lane.bytes -= bytes;
		this.#bytes -= bytes;
	}

	async #run(
		source: RuntimeLogSource,
		key: string,
		filename: string,
		registeredSession: RegisteredLogSession | undefined,
	): Promise<void> {
		const lane = this.#lanes.get(key)!;
		try {
			while (lane.pending.length) {
				let bytes = 0;
				let count = 0;
				for (const record of lane.pending) {
					if (bytes + record.bytes > MAX_BATCH_BYTES) break;
					bytes += record.bytes;
					count++;
				}
				const records = lane.pending.splice(0, count);
				if (!lane.pending.length) this.#pending[lane.level].delete(lane);
				const batch = Buffer.allocUnsafe(bytes);
				let offset = 0;
				for (const record of records) {
					batch.write(record.line, offset, record.bytes - 1, "utf8");
					offset += record.bytes;
					batch[offset - 1] = NEWLINE;
				}
				try {
					await this.#writeBatch(source, lane.level, key, filename, batch, registeredSession);
				} catch {
					for (const onFailure of new Set(records.map(record => record.onFailure))) {
						try {
							onFailure();
						} catch {
							// A failed notification (for example, a closed connection) must not stop the writer.
						}
					}
				} finally {
					this.#release(lane, bytes);
				}
			}
		} finally {
			this.#release(lane, lane.bytes);
			this.#lanes.delete(key);
			this.#pending[lane.level].delete(lane);
		}
	}

	async #writeBatch(
		source: RuntimeLogSource,
		level: LogLevel,
		key: string,
		filename: string,
		batch: Buffer,
		registeredSession: RegisteredLogSession | undefined,
	): Promise<void> {
		const failover = this.#fallbacks.get(key);
		let paths = this.#paths.get(key);
		if (!failover && !paths) {
			paths = runtimeLogPaths(source, level, registeredSession);
			if (!registeredSession) this.#paths.set(key, paths);
		}
		const { directory, fallback, sessionFallback, sessionDirectory }: RuntimeLogPaths = failover
			? { directory: failover }
			: await paths!.catch(error => {
					this.#paths.delete(key);
					throw error;
				});
		const progress = { committed: 0 };
		try {
			await this.#append(directory, filename, batch, progress, sessionDirectory);
		} catch (error) {
			this.#paths.delete(key);
			if (!isIntranetStorageError(error)) throw error;
			const recovery: RuntimeLogPaths | undefined = sessionFallback
				? await runtimeLogPaths(source, level, registeredSession, true)
				: fallback
					? { directory: fallback }
					: undefined;
			if (!recovery || recovery.directory === directory) throw error;
			if (fallback) this.#fallbacks.set(key, fallback);
			if (progress.committed < batch.length) {
				await this.#append(
					recovery.directory,
					filename,
					batch.subarray(progress.committed),
					{ committed: 0 },
					recovery.sessionDirectory,
				);
			}
		}
	}

	async #append(
		directory: string,
		filename: string,
		batch: Buffer,
		progress: { committed: number },
		sessionDirectory?: true,
	): Promise<void> {
		const file = path.join(directory, filename);
		const previous = this.#files.get(file);
		const write = async () => {
			try {
				if (!this.#prepared.has(directory)) {
					// A project move can remove the verified custom-session location
					// before this queued append. Let the write fail rather than recreate it.
					if (!sessionDirectory) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
					if (!(await fs.lstat(directory)).isDirectory()) throw errno("Invalid log directory", "ELOOP");
					this.#prepared.add(directory);
					if (!this.#migrationStarted.has(directory)) {
						this.#migrationStarted.add(directory);
						const migration = prepareExistingLogs(directory)
							.catch(() => {})
							.finally(() => this.#migrations.delete(migration));
						this.#migrations.add(migration);
					}
				}
				await appendBatch(file, batch, progress);
			} catch (error) {
				this.#prepared.delete(directory);
				throw error;
			}
		};
		const result = previous ? previous.then(write) : write();
		const barrier = result.then(
			() => {},
			() => {},
		);
		this.#files.set(file, barrier);
		try {
			await result;
		} finally {
			if (this.#files.get(file) === barrier) this.#files.delete(file);
		}
	}
}
