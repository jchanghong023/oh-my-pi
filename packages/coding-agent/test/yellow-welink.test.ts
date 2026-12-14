import { expect, it } from "bun:test";
import * as path from "node:path";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { messageZip, transferComplete } from "../src/welink/yellow-transfer";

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
		{ id: 102, time, text: "", files: files("截图.png") },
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
			files: Buffer.from(JSON.stringify([{ file_name: path.basename(file_path), file_path }])).toString("base64"),
		})),
	);
	const archive = await openArchive({ bytes, format: "zip" });
	const decoder = new TextDecoder();
	expect(decoder.decode((await archive.readFile("files/101_photo.png")).bytes)).toBe("original");
	expect(decoder.decode((await archive.readFile("files/102_preview.png")).bytes)).toBe("preview");
});

it("does not acknowledge a different upload or a success before the target STOR", () => {
	const target = "STOR omp_welink.zip\r\n";
	const done = "226 Transfer complete.\r\n";
	expect(transferComplete(done + target + "STOR other.zip\r\n" + done)).toBe(false);
	expect(transferComplete(target + done)).toBe(true);
});

it("does not acknowledge the upload when 226 belongs to a directory listing", () => {
	const log = "STOR omp_welink.zip\r\nMLSD\r\n150 Opening data connection.\r\n226 Transfer complete.\r\n";
	expect(transferComplete(log)).toBe(false);
});
