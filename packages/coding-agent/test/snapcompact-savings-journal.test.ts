import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb, initDb } from "@oh-my-pi/omp-stats/db";
import { getGainDashboardStats } from "@oh-my-pi/omp-stats/gain-aggregator";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createSnapcompactSavingsRecorder } from "@oh-my-pi/pi-coding-agent/session/snapcompact-savings-journal";
import * as offlineRoot from "@oh-my-pi/pi-natives/offline-root";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	__resetDirsFromEnvForTests,
	__saveDirsForTests,
	getConfigRootDir,
	getSessionsDir,
} from "@oh-my-pi/pi-utils/dirs";
import { mockSharedMemory, UID } from "../../utils/test/helpers/offline-cache";

function model() {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled journal fixture model");
	return bundled;
}

it("does not create a journal without a session or for non-positive savings", async () => {
	using dir = TempDir.createSync("omp-snapcompact-journal-");
	const journal = dir.join("savings.jsonl");
	const selected = model();
	await createSnapcompactSavingsRecorder(() => null, journal)([{ toolCallId: "call_1", savedTokens: 5000 }], selected);
	await createSnapcompactSavingsRecorder(() => dir.join("session.jsonl"), journal)(
		[
			{ toolCallId: "zero", savedTokens: 0 },
			{ toolCallId: "negative", savedTokens: -10 },
		],
		selected,
	);
	expect(await Bun.file(journal).exists()).toBe(false);
});

it("does not show another intranet config root's savings in Gain", async () => {
	using dir = TempDir.createSync("omp-snapcompact-journal-");
	const restoreDirs = __saveDirsForTests();
	const shm = mockSharedMemory();
	// Back the simulated mount with real files so the recorder and Gain both perform actual I/O.
	const shared = dir.join("shm", `omp-${UID}`);
	const sharedProfile = path.join(shared, "profiles", "work");
	const cacheRoot = spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(sharedProfile);
	const privateRoot = spyOn(offlineRoot, "resolveLinuxPrivateCacheRoot").mockReturnValue(shared);
	async function activateRoot(name: string): Promise<void> {
		closeDb();
		process.env.OMP_CONFIG_ROOT = dir.join(name);
		// Give each config root its own real SQLite database without testing SQLite routing here.
		delete process.env.OMP_OFFLINE;
		__resetDirsFromEnvForTests();
		await fs.mkdir(getConfigRootDir(), { recursive: true });
		await initDb();
		process.env.OMP_OFFLINE = "1";
	}

	try {
		process.env.OMP_PROFILE = "work";
		await activateRoot("first");
		const session = path.join(getSessionsDir(), "project", "first-session.jsonl");
		const secondSession = dir.join(
			"second",
			"profiles",
			"work",
			"agent",
			"sessions",
			"project",
			"second-session.jsonl",
		);
		const timestamp = "2026-12-01T00:00:00.000Z";
		await Bun.write(
			session,
			`${JSON.stringify({ type: "session", version: 3, id: "first", timestamp, cwd: dir.join("project") })}\n`,
		);
		await Bun.write(
			secondSession,
			`${JSON.stringify({ type: "session", version: 3, id: "second", timestamp, cwd: dir.join("project") })}\n`,
		);
		const selected = model();
		await createSnapcompactSavingsRecorder(() => session)([{ toolCallId: "call_1", savedTokens: 5000 }], selected);
		const legacyRecord = {
			ts: Date.parse(timestamp),
			provider: selected.provider,
			model: selected.id,
			toolCallId: "legacy",
		};
		const mixed = [
			{ ...legacyRecord, session, savedTokens: 100 },
			{ ...legacyRecord, session, toolCallId: "call_1", savedTokens: 5000 },
			{ ...legacyRecord, session: secondSession, savedTokens: 200 },
			{ ...legacyRecord, session: path.join(getSessionsDir(), "missing.jsonl"), savedTokens: 999 },
		];
		await Bun.write(
			path.join(sharedProfile, "snapcompact-savings.jsonl"),
			`${mixed.map(r => JSON.stringify(r)).join("\n")}\n`,
		);
		expect((await getGainDashboardStats("all")).bySource.snapcompact).toMatchObject({ hits: 2, savedTokens: 5100 });

		await activateRoot("second");
		expect((await getGainDashboardStats("all")).bySource.snapcompact).toMatchObject({ hits: 1, savedTokens: 200 });
	} finally {
		closeDb();
		privateRoot.mockRestore();
		cacheRoot.mockRestore();
		shm.restore();
		restoreDirs();
	}
});
