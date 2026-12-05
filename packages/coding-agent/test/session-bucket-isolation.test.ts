import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	findSessionFiles,
	listAllSessions,
	listRecentProjects,
	listRecentSessions,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { assistant, useTempAgentDir } from "./helpers/session-dirs-3";

const SESSION_ID = "0198aaaa-0000-7000-8000-000000000001";
const SESSION_NAME = `2026-10-15T00-00-00-000Z_${SESSION_ID}.jsonl`;
const modeBitsUnavailable = process.platform === "win32" || process.getuid?.() === 0;
const ioError = (code: string) => Object.assign(new Error("I/O failure"), { code });

describe("cross-project session bucket isolation", () => {
	let sessionsRoot = "";
	let blockedBucket = "";
	let sessionFile = "";
	const restoreModes: string[] = [];

	async function lock(dir: string) {
		await fs.promises.chmod(dir, 0o000);
		restoreModes.push(dir);
	}

	beforeEach(async () => {
		sessionsRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-session-buckets-"));
		blockedBucket = path.join(sessionsRoot, "z-unavailable");
		await fs.promises.mkdir(blockedBucket);
		sessionFile = path.join(sessionsRoot, "a-readable", SESSION_NAME);
		const timestamp = "2026-10-15T00:00:00.000Z";
		await Bun.write(
			sessionFile,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: SESSION_ID, timestamp, cwd: "/tmp/project", title: "t" })}\n${JSON.stringify({ type: "message", id: "user-1", timestamp, message: { role: "user", content: "ping", timestamp: 0 } })}\n`,
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of restoreModes.splice(0)) await fs.promises.chmod(dir, 0o700);
		await fs.promises.rm(sessionsRoot, { recursive: true, force: true });
	});

	it.skipIf(modeBitsUnavailable)("keeps an exact session match when an unrelated bucket is unreadable", async () => {
		await lock(blockedBucket);
		await expect(fs.promises.readdir(blockedBucket)).rejects.toMatchObject({ code: "EACCES" });

		expect(await findSessionFiles(SESSION_ID, sessionsRoot)).toEqual([sessionFile]);
		expect((await listAllSessions(undefined, sessionsRoot)).map(s => s.id)).toEqual([SESSION_ID]);
		expect((await listRecentSessions({ limit: 10, sessionsRoot })).map(s => s.id)).toEqual([SESSION_ID]);
		expect((await listRecentProjects(10, { sessionsRoot })).map(p => p.latest.id)).toEqual([SESSION_ID]);
	});

	it.each(["EACCES", "EPERM", "ENOENT", "ENOTDIR"])("discards a bucket's partial matches on %s", async code => {
		await fs.promises.copyFile(sessionFile, path.join(blockedBucket, SESSION_NAME));
		const scan = Bun.Glob.prototype.scan;
		vi.spyOn(Bun.Glob.prototype, "scan").mockImplementation(async function* (this: Bun.Glob, options) {
			if (typeof options === "object" && options.cwd === path.toNamespacedPath(blockedBucket)) {
				yield SESSION_NAME;
				throw ioError(code);
			}
			yield* scan.call(this, options);
		});

		expect(await findSessionFiles(SESSION_ID, sessionsRoot)).toEqual([sessionFile]);
	});

	it("surfaces unexpected bucket and root enumeration failures during exact-id lookup", async () => {
		const bucketFailure = ioError("EIO");
		vi.spyOn(Bun.Glob.prototype, "scan").mockImplementationOnce(async function* () {
			yield SESSION_NAME;
			throw bucketFailure;
		});
		await expect(findSessionFiles(SESSION_ID, sessionsRoot)).rejects.toBe(bucketFailure);

		const rootFailure = ioError("EIO");
		vi.spyOn(fs.promises, "readdir").mockRejectedValueOnce(rootFailure);
		await expect(findSessionFiles(SESSION_ID, sessionsRoot)).rejects.toBe(rootFailure);
	});

	it.skipIf(modeBitsUnavailable)("surfaces an unreadable sessions root instead of claiming it is empty", async () => {
		await lock(sessionsRoot);
		await expect(findSessionFiles(SESSION_ID, sessionsRoot)).rejects.toMatchObject({ code: "EACCES" });
	});

	it("keeps missing or non-directory sessions roots empty", async () => {
		expect(await findSessionFiles(SESSION_ID, path.join(sessionsRoot, "missing"))).toEqual([]);
		expect(await findSessionFiles(SESSION_ID, sessionFile)).toEqual([]);
	});
});

describe.skipIf(process.platform !== "win32")("cross-project Windows session listing", () => {
	const dirs = useTempAgentDir("omp-session-long-bucket-");

	it("lists both projects at the 259/260-character boundary with plain absolute paths", async () => {
		const sessionsRoot = getSessionsDir();
		const expected = [];
		for (const [project, length] of [
			["Alpha", 260],
			["Beta", 259],
		] as const) {
			const cwd = path.join(dirs.cwd, project);
			await fs.promises.mkdir(cwd);
			const prefix = `${project}-`;
			const bucket = path.join(sessionsRoot, prefix.padEnd(length - sessionsRoot.length - 1, "a"));
			for (const turn of [1, 2]) {
				const session = SessionManager.create(cwd, bucket);
				const firstMessage = `${project} session ${turn}`;
				try {
					session.appendMessage({ role: "user", content: firstMessage, timestamp: 1 });
					session.appendMessage(assistant([{ type: "text", text: "reply" }]));
					await session.flush();
					expected.push({
						cwd,
						firstMessage,
						id: session.getSessionId(),
						path: path.join(bucket, path.basename(session.getSessionFile()!)),
					});
				} finally {
					await session.close();
				}
			}
		}

		const sessions = await SessionManager.listAll();
		expect(
			sessions.map(({ cwd, firstMessage, id, path }) => ({ cwd, firstMessage, id, path })).sort(byPrompt),
		).toEqual(expected.sort(byPrompt));
	});
});

function byPrompt(a: { firstMessage: string }, b: { firstMessage: string }): number {
	return a.firstMessage.localeCompare(b.firstMessage);
}
