import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import * as locks from "@oh-my-pi/pi-utils/file-lock";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { readServiceStatus } from "../src/commands/yellow-welink";
import { tryAcquireWeLinkLock } from "../src/welink/yellow-history";
import { messageZip, resolveAttachment, UploadConfirmation } from "../src/welink/yellow-transfer";

it("keeps ordered text and cached images in one receiver-compatible batch without attaching arbitrary paths", async () => {
	await using tmp = await TempDir.create();
	const root = path.join(tmp.path(), "account");
	const outside = path.join(tmp.path(), "private.txt");
	await Bun.write(outside, "private");
	await Bun.write(path.join(root, "ReceiveFiles", "截图.png"), "pixels");
	const time = new Date(2026, 11, 14, 10, 30, 1).getTime();
	function files(file_name: string, file_path?: string) {
		return Buffer.from(Bun.gzipSync(JSON.stringify([{ file_name, file_path }]))).toString("base64");
	}
	const bytes = await messageZip(root, [
		{ id: 101, time, text: "请分析", files: "" },
		{ id: 102, time, text: "", files: files("截图.png", path.join(root, "ReceiveFiles", "截图.png")) },
		{ id: 103, time, text: "", files: files("private.txt", outside) },
	]);
	const archive = await openArchive({ bytes, format: "zip" });
	const transcript = "messages/2026-12-14_103001_101-103.md";
	expect(
		[...archive.indexEntries()]
			.filter(e => !e.isDirectory)
			.map(e => e.path)
			.sort(),
	).toEqual(["files/102_截图.png", transcript]);
	expect(new TextDecoder().decode((await archive.readFile(transcript)).bytes)).toBe(
		"[2026-12-14 10:30:01] 请分析\n[2026-12-14 10:30:01] [图片] files/102_截图.png\n[2026-12-14 10:30:01] [文件] 未取到本地文件（private.txt）\n",
	);
});

it("packs the cached original and falls back to the referenced thumbnail when no original exists", async () => {
	await using tmp = await TempDir.create();
	const root = tmp.path();
	const thumbnail = path.join(root, "ReceiveFiles", "photo.png");
	const onlyThumbnail = path.join(root, "ReceiveFiles", "preview.png");
	await Bun.write(thumbnail, "thumbnail");
	await Bun.write(onlyThumbnail, "preview");
	await Bun.write(path.join(root, "originalImgfiles", "photo.png"), "original");

	const time = new Date(2026, 11, 14, 10, 30, 1).getTime();
	const bytes = await messageZip(
		root,
		[thumbnail, onlyThumbnail].map((file_path, index) => ({
			id: 101 + index,
			time,
			text: "",
			files: Buffer.from(
				JSON.stringify([
					{ file_name: path.basename(file_path), file_path, file_md5: Bun.MD5.hash("original", "hex") },
				]),
			).toString("base64"),
		})),
	);
	const archive = await openArchive({ bytes, format: "zip" });
	const decoder = new TextDecoder();
	expect(decoder.decode((await archive.readFile("files/101_photo.png")).bytes)).toBe("original");
	expect(decoder.decode((await archive.readFile("files/102_preview.png")).bytes)).toBe("preview");
});

it("does not guess a file from another chat by name or size", async () => {
	await using tmp = await TempDir.create();
	const root = tmp.path();
	const first = path.join(root, "A", "ReceiveFiles", "photo.png");
	const second = path.join(root, "B", "ReceiveFiles", "photo.png");
	const files = Buffer.from(JSON.stringify([{ file_name: "photo.png" }])).toString("base64");
	const find = (text = "") => resolveAttachment(root, { text, files });
	await Bun.write(second, "unrelated larger file");
	expect((await find())?.found).toBeUndefined();
	await Bun.write(first, "right");
	expect((await find())?.found).toBeUndefined();
	const text = "/:um_begin{md5:" + Bun.MD5.hash("right", "hex") + "}/:um_end";
	expect((await find(text))?.found?.file).toBe(await fs.realpath(first));
	await fs.rm(first);
	expect((await find(text))?.found).toBeUndefined();
});

it("skips oversized attachments and still forwards later text and files", async () => {
	await using tmp = await TempDir.create();
	const root = tmp.path();
	const file = async (id: number, name: string) => {
		const file_path = path.join(root, "ReceiveFiles", name);
		await Bun.write(file_path, "ok");
		if (id === 1) await fs.truncate(file_path, 128 * 1024 * 1024 + 1);
		return {
			id,
			time: 1,
			text: "",
			files: Buffer.from(JSON.stringify([{ file_name: name, file_path }])).toString("base64"),
		};
	};
	const bytes = await messageZip(root, [
		await file(1, "big.pdf"),
		{ id: 2, time: 1, text: "later", files: "" },
		await file(3, "small.txt"),
	]);
	const archive = await openArchive({ bytes, format: "zip" });
	const paths = [...archive.indexEntries()].map(e => e.path);
	expect(paths).toContain("files/3_small.txt");
	expect(paths).not.toContain("files/1_big.pdf");
	const text = new TextDecoder().decode((await archive.readFile(paths.find(p => p.endsWith(".md"))!)).bytes);
	expect(text).toContain("已跳过（big.pdf）");
	expect(text).toContain("later");
});

it("reports access denial as contention only if a machine lease actually exists", async () => {
	await using tmp = await TempDir.create();
	const machine = path.join(tmp.path(), "machine");
	const owner = locks.tryAcquireFileLock(machine);
	if (!owner) throw new Error("Could not acquire test lease");
	const denied = vi.spyOn(locks, "tryAcquireFileLock").mockImplementation(() => {
		throw new Error("Access denied");
	});
	try {
		expect(tryAcquireWeLinkLock(machine)).toBeNull();
		owner.release();
		expect(() => tryAcquireWeLinkLock(machine)).toThrow("Access denied");
	} finally {
		denied.mockRestore();
		owner.release();
	}
});

it("does not recognize the previous status as owned while the next service initializes", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "status.json");
	await Bun.write(file, JSON.stringify({ token: "previous", pid: 11, phase: "已停止", pending: 0 }));
	const lock = locks.tryAcquireFileLock(path.join(tmp.path(), "next.stop"));
	if (!lock) throw new Error("Could not acquire a new service lease");
	try {
		expect((await readServiceStatus(file)).owned).toBe(false);
		await Bun.write(
			file,
			JSON.stringify({ token: "next", pid: 12, groupName: "Red_OMP", phase: "正在启动", pending: 0 }),
		);
		expect(await readServiceStatus(file)).toMatchObject({
			owned: true,
			state: { token: "next", pid: 12, groupName: "Red_OMP" },
		});
	} finally {
		lock.release();
	}
});

it("does not acknowledge an old STOR, a different upload, or a directory listing", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "log.txt");
	const target = "STOR omp_welink.zip\r\n";
	const done = "226 Transfer complete.\r\n";
	const offset = await Bun.write(file, target);
	const confirmation = new UploadConfirmation(offset);

	await fs.appendFile(file, done + target + "STOR other.zip\r\n" + done + target + "ML");
	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, "SD\r\n150 Opening data connection.\r\n" + done);
	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, target + done);
	expect(await confirmation.read(file)).toBe(true);
});

it("acknowledges after more than 2 MiB of new logs and across read and poll boundaries", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "log.txt");
	const noise = ("x".repeat(254) + "\r\n").repeat(8_200);
	const boundary = 33 * 64 * 1024;
	await Bun.write(file, noise + "x".repeat(boundary - noise.length - 5) + "\nSTOR omp_welink.zip\r\n226 Transfer com");
	const confirmation = new UploadConfirmation(0);

	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, "plete.\r\n");
	expect(await confirmation.read(file)).toBe(true);
});
