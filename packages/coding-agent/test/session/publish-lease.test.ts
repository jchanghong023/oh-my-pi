import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { tryAcquireSessionLease } from "../../src/session/lease-client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

it("excludes rewrites and raw appends while a different daemon connection owns the publish key", async () => {
	await using _daemon = await IsolatedDaemon.running();
	using dir = TempDir.createSync("omp-publish-lease-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	const params = { profile: getSessionsDir(), key: `publish:${file}` };
	storage.writeTextSync(file, "original\n");
	const writer = storage.openWriter(file);
	const peer = await daemonClient();
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	try {
		expect(() => writer.appendSync!("lost\n")).toThrow(SessionLockError);
		await expect(storage.writeTextAtomic(file, "overwritten\n")).rejects.toBeInstanceOf(SessionLockError);
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(file, "utf8")).toBe("original\n");
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
	const managed = storage.openWriter(file, { managed: true });
	try {
		expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(false);
		managed.appendSync!("next\n");
		expect(fs.readFileSync(file, "utf8")).toBe("original\nnext\n");
	} finally {
		await managed.close();
	}
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	await peer.call(SESSION_LEASES_KIND, "release", params);
	expect(fs.readdirSync(dir.path())).toEqual(["session.jsonl"]);
}, 15_000);

it("does not append or republish a protected journal while the daemon is disconnected", async () => {
	await using _daemon = await IsolatedDaemon.running();
	using dir = TempDir.createSync("omp-publish-disconnect-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	storage.writeTextSync(file, "original\n");
	const peer = await daemonClient();
	const id = crypto.randomUUID();
	const lease = tryAcquireSessionLease(id)!;
	const writer = storage.openWriter(file, { managed: true });
	try {
		expect(await peer.call(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids: [id] })).toEqual([true]);
		writer.appendSync!("connected\n");
		await peer.request({ op: "shutdown" });
		await waitFor(() => !daemonLockHeld(), "daemon shutdown", 3_000);
		await waitFor(
			() => {
				try {
					lease.assertHeld();
				} catch (error) {
					return error;
				}
			},
			"loss of the protected lease",
			1_000,
		);

		expect(() => writer.appendSync!("disconnected\n")).toThrow(/Session lease daemon connection was lost/);
		expect(() => storage.writeTextSync(file, "overwrite\n")).toThrow(/Session lease daemon connection was lost/);
		expect(fs.readFileSync(file, "utf8")).toBe("original\nconnected\n");
		await expect(writer.close()).rejects.toThrow(/Session lease daemon connection was lost/);
	} finally {
		lease.release();
		await writer.close().catch(() => {});
	}
}, 15_000);
