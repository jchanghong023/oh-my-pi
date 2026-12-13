import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { NumberedRoomClient } from "@oh-my-pi/pi-coding-agent/collab/numbered-room";
import { hostFixture } from "../helpers/ucodingagen12";
import { startNumberedRoomService } from "./helpers/numbered-room-service";

const repo = resolve(import.meta.dir, "../../../..");
const probe = resolve(repo, "scripts/install-tests/numbered-room.ts");

test("numbered rooms route live sessions and revoke closed numbers over the loopback protocol", async () => {
	const child = Bun.spawn([process.execPath, probe], {
		cwd: repo,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exitCode, `${output}\n${errors}`).toBe(0);
}, 45_000);

test("an immediate restart survives a close handler slower than the stop settle window", async () => {
	// The successor's claim can reach the service while its close handler for
	// the previous host is still pending; the claim must retry instead of
	// reporting the number occupied.
	const service = startNumberedRoomService({ hostCloseDelayMs: 450 });
	const client = new NumberedRoomClient("127.0.0.1");
	const roomNumber = "slow-close-room";
	const { ctx } = hostFixture();
	try {
		const first = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
		await first.start("");
		await first.stop("restart");

		const second = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
		try {
			await second.start("");
		} finally {
			await second.stop("test done");
		}
	} finally {
		service.stop();
	}
}, 15_000);

test("a number another room holds is refused without waiting", async () => {
	// Only a number this process just closed may wait for the service's close
	// handler; a claim of a live room's number must not retry.
	const service = startNumberedRoomService();
	const client = new NumberedRoomClient("127.0.0.1");
	const roomNumber = "held-room";
	const { ctx } = hostFixture();
	const first = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
	try {
		await first.start("");
		const startedAt = Date.now();
		const second = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
		try {
			await expect(second.start("")).rejects.toThrow("already in use");
			expect(Date.now() - startedAt).toBeLessThan(1_000);
		} finally {
			await second.stop("test done").catch(() => {});
		}
	} finally {
		await first.stop("test done").catch(() => {});
		service.stop();
	}
}, 15_000);

test("a numbered stop releases the room number before returning", async () => {
	// The service drops the claim only after its delayed close handler runs: an
	// immediate restart inside that window would be refused as occupied.
	const service = startNumberedRoomService({ hostCloseDelayMs: 100 });
	const client = new NumberedRoomClient("127.0.0.1");
	const roomNumber = "restart-room";
	const { ctx } = hostFixture();
	try {
		const first = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
		await first.start("");
		await first.stop("restart");

		expect(service.hasNumber(roomNumber)).toBe(false);
		const second = new CollabHost(ctx, { numberedRoom: { client, roomNumber } });
		try {
			await second.start("");
		} finally {
			await second.stop("test done");
		}
	} finally {
		service.stop();
	}
}, 15_000);
