import { Database } from "bun:sqlite";
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import * as locks from "@oh-my-pi/pi-utils/file-lock";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import YellowWeLink, {
	prepareWeLinkZip,
	readServiceStatus,
	runWeLinkForwarder,
	withWeLinkStartup,
} from "../src/commands/yellow-welink";
import { historyReader, TransferError, tryAcquireWeLinkLock } from "../src/welink/yellow-history";
import { attachment, messageZip, resolveAttachment, UploadConfirmation } from "../src/welink/yellow-transfer";
import samples from "./fixtures/welink-filelists.json";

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
	const longName = "图".repeat(21845) + ".png";
	const bytes = await messageZip(root, [
		await file(1, "big.pdf"),
		{
			id: 2,
			time: 1,
			text: "caption",
			files: Buffer.from(
				JSON.stringify([{ file_name: longName, file_path: path.join(root, "ReceiveFiles", "small.txt") }]),
			).toString("base64"),
		},
		{ id: 3, time: 1, text: "later", files: "" },
		await file(4, "small.txt"),
	]);
	const archive = await openArchive({ bytes, format: "zip" });
	const paths = [...archive.indexEntries()].map(e => e.path);
	expect(paths).toContain("files/4_small.txt");
	expect(paths).not.toContain("files/1_big.pdf");
	const text = new TextDecoder().decode((await archive.readFile(paths.find(p => p.endsWith(".md"))!)).bytes);
	expect(text).toContain("已跳过（big.pdf）");
	expect(text).toContain("caption");
	expect(text).toContain(`已跳过（${longName}）`);
	expect(text).toContain("later");
});

it.each([
	{ code: "EBUSY", lookup: true },
	{ code: "EACCES", lookup: false },
	{ code: "ENOENT", lookup: false },
])("skips unreadable attachments ($code) and forwards later messages", async ({ code, lookup }) => {
	await using tmp = await TempDir.create();
	const blocked = tmp.join("ReceiveFiles", "blocked.png");
	const later = tmp.join("ReceiveFiles", "later.txt");
	await Bun.write(blocked, "blocked");
	await Bun.write(later, "later file");
	const blockedPath = await fs.realpath(blocked);
	const error = Object.assign(new Error("Attachment cannot be read"), { code });
	const realFile = Bun.file.bind(Bun);
	const fileSpy = vi.spyOn(Bun, "file").mockImplementation((source, options) => {
		const file = realFile(source as string, options);
		if (source !== blockedPath) return file;
		if (lookup) {
			file.stream = () =>
				new ReadableStream<Uint8Array<ArrayBuffer>>({
					start(controller) {
						controller.error(error);
					},
				});
		} else {
			file.bytes = async () => {
				throw error;
			};
		}
		return file;
	});
	const files = (info: Record<string, string>) => Buffer.from(JSON.stringify([info])).toString("base64");
	try {
		const bytes = await messageZip(tmp.path(), [
			{
				id: 1,
				time: 1,
				text: "",
				files: files(
					lookup
						? { file_name: "blocked.png", file_md5: Bun.MD5.hash("blocked", "hex") }
						: { file_name: "blocked.png", file_path: blocked },
				),
			},
			{ id: 2, time: 1, text: "later message", files: "" },
			{ id: 3, time: 1, text: "", files: files({ file_name: "later.txt", file_path: later }) },
		]);
		const archive = await openArchive({ bytes, format: "zip" });
		const paths = [...archive.indexEntries()].map(entry => entry.path);
		expect(paths).not.toContain("files/1_blocked.png");
		const decoder = new TextDecoder();
		expect(decoder.decode((await archive.readFile("files/3_later.txt")).bytes)).toBe("later file");
		const transcript = decoder.decode((await archive.readFile(paths.find(p => p.endsWith(".md"))!)).bytes);
		expect(transcript).toContain("未取到本地文件（blocked.png）");
		expect(transcript).toContain("later message");
	} finally {
		fileSpy.mockRestore();
	}
});

it("propagates cache root failures instead of marking an attachment missing", async () => {
	await using tmp = await TempDir.create();
	const files = Buffer.from(JSON.stringify([{ file_name: "photo.png" }])).toString("base64");
	await expect(messageZip(tmp.join("missing-account"), [{ id: 1, time: 1, text: "", files }])).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("preserves WeLink attachment captions without printing metadata placeholders", async () => {
	await using tmp = await TempDir.create();
	const file_path = tmp.join("ReceiveFiles", "photo.png");
	await Bun.write(file_path, "pixels");
	const files = (file_name?: string, file_path?: string) =>
		Buffer.from(JSON.stringify([{ file_name, file_path }])).toString("base64");
	const bytes = await messageZip(tmp.path(), [
		{ id: 1, time: 1, text: "请看图片中的第二行", files: files("photo.png", file_path) },
		{ id: 2, time: 1, text: "这张也请对比", files: files("missing.png") },
		{ id: 3, time: 1, text: "photo.png", files: files(undefined, file_path) },
		{ id: 4, time: 1, text: "/:um_begin{image}/:um_end", files: files("descriptor.png", file_path) },
	]);
	const archive = await openArchive({ bytes, format: "zip" });
	const paths = [...archive.indexEntries()].map(entry => entry.path);
	const transcript = new TextDecoder().decode((await archive.readFile(paths.find(p => p.endsWith(".md"))!)).bytes);
	expect(transcript).toContain("请看图片中的第二行");
	expect(transcript).toContain("files/1_photo.png");
	expect(transcript).toContain("这张也请对比");
	expect(transcript).toContain("未取到本地文件（missing.png）");
	expect(transcript).toContain("files/3_photo.png");
	expect(transcript.match(/photo\.png/g)).toHaveLength(2);
	expect(transcript).toContain("files/4_descriptor.png");
	expect(transcript).not.toContain("/:um_begin");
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

it("rejects an unknown forwarding action with usage and a nonzero exit status", async () => {
	const previousExitCode = process.exitCode ?? 0;
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	// Even if dispatch accidentally accepts an unknown action, it must not reach the real service.
	const release = vi.spyOn(os, "release").mockReturnValue("10.0.19045");
	try {
		process.exitCode = 0;
		await new YellowWeLink(["restart"], { bin: "omp", version: "test", commands: new Map() }).run();
		expect(process.exitCode).toBe(1);
		expect(stderr.mock.calls.flat().join("\n")).toMatch(/omp yellow-welink start.*stop.*status/);
	} finally {
		process.exitCode = previousExitCode;
		stderr.mockRestore();
		release.mockRestore();
	}
});

it("keeps recent activity and reports a failed restart after its lease is released", async () => {
	await using tmp = await TempDir.create();
	const file = tmp.join("status.json");
	const activity = { groupName: "Red_OMP", lastMessage: "10:00", lastUpload: "10:01 上传成功" };
	await Bun.write(file, JSON.stringify({ token: "previous", pid: 11, phase: "已停止", pending: 0, ...activity }));
	const lock = locks.tryAcquireFileLock(tmp.join("next.stop"));
	if (!lock) throw new Error("Could not acquire a new service lease");
	try {
		expect((await readServiceStatus(file)).owned).toBe(false);
		await expect(
			withWeLinkStartup(tmp.path(), "next", async () => {
				expect(await readServiceStatus(file)).toMatchObject({
					owned: true,
					state: { phase: "正在启动", ...activity },
				});
				throw new TransferError("请配置 WELINK_DB_KEY 后重新打开终端");
			}),
		).rejects.toThrow("请配置 WELINK_DB_KEY 后重新打开终端");
	} finally {
		lock.release();
	}
	expect(await readServiceStatus(file)).toMatchObject({
		owned: false,
		state: { phase: "已停止", error: "请配置 WELINK_DB_KEY 后重新打开终端", ...activity },
	});
});

const batchName = "omp_welink_1797327076176_101_103.zip";

it("reuses the original batch name and ZIP after restart even when attachment contents change", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "pending.json");
	const batch = { account: "a", group: "1", ids: [101, 103] };
	const clock = vi.spyOn(Date, "now").mockReturnValue(1797327076176);
	try {
		await expect(
			prepareWeLinkZip(file, batch, async () => {
				throw new Error("cannot build archive");
			}),
		).rejects.toThrow("cannot build archive");
		clock.mockReturnValue(1797327076177);
		const first = await prepareWeLinkZip(file, await Bun.file(file).json(), async () => Buffer.from("original"));
		expect(path.basename(first)).toBe(batchName);
		const restored = await prepareWeLinkZip(file, await Bun.file(file).json(), async () => Buffer.from("changed"));
		expect(restored).toBe(first);
		expect(await Bun.file(restored).text()).toBe("original");
	} finally {
		clock.mockRestore();
	}
});

it("persists later messages during upload and retries, then confirms restored batches in order", async () => {
	await using tmp = await TempDir.create();
	const stateDir = tmp.path();
	const pending = path.join(stateDir, "pending.json");
	const status = path.join(stateDir, "status.json");
	const token = "test";
	const stop = path.join(stateDir, `${token}.stop`);
	let visible = 101;
	function run(tail: number, uploads: Array<PromiseWithResolvers<boolean>>, step: (now: number) => Promise<void>) {
		let now = 0;
		const history = {
			account: stateDir,
			group: "1",
			groupName: "redomp",
			tail,
			after: (cursor: number) => Array.from({ length: Math.max(0, visible - cursor) }, (_, i) => cursor + i + 1),
			messages: (ids: number[]) => ids.map(id => ({ id, time: 1797327076176, text: `message ${id}`, files: "" })),
		};
		const sent: string[] = [];
		const done = runWeLinkForwarder({
			stateDir,
			token,
			ready: path.join(stateDir, "ready"),
			initialHistory: history,
			refreshHistory: async () => history,
			async send(zip) {
				const upload = uploads[sent.length];
				sent.push(zip);
				if (!(await upload?.promise)) throw new TransferError("测试上传失败");
			},
			now: () => now,
			async wait() {
				try {
					await step(now);
					now += 1000;
				} catch (e) {
					for (const upload of uploads) upload.resolve(false);
					throw e;
				}
			},
		});
		return { sent, done };
	}

	const first = Promise.withResolvers<boolean>();
	const retry = Promise.withResolvers<boolean>();
	const live = run(100, [first, retry], async now => {
		switch (now) {
			case 5000:
				expect(live.sent).toHaveLength(1);
				visible = 102;
				break;
			case 6000:
				expect(live.sent).toHaveLength(1);
				expect(await Bun.file(pending).json()).toMatchObject({ ids: [101], nextIds: [102] });
				expect(await Bun.file(status).json()).toMatchObject({ pending: 2, phase: "上传中" });
				visible = 103;
				first.resolve(false);
				break;
			case 7000:
				expect(await Bun.file(pending).json()).toMatchObject({ ids: [101], nextIds: [102, 103] });
				expect(await Bun.file(status).json()).toMatchObject({
					pending: 3,
					phase: "等待重试",
					error: "测试上传失败",
				});
				break;
			case 8000:
				expect(live.sent).toEqual([live.sent[0], live.sent[0]]);
				visible = 104;
				break;
			case 9000:
				expect(await Bun.file(pending).json()).toMatchObject({ ids: [101], nextIds: [102, 103, 104] });
				await Bun.write(stop, "");
				retry.resolve(false);
				break;
			default:
				expect(now).toBeLessThan(5000);
		}
	});
	await live.done;
	const previous = await Bun.file(status).json();
	expect(previous).toMatchObject({
		pending: 4,
		phase: "已停止",
		error: "测试上传失败",
		lastUpload: expect.stringContaining("上传失败"),
		lastMessage: expect.any(String),
	});
	const original = live.sent[0];
	expect(await Bun.file(original).exists()).toBe(true);

	visible = 105; // Arrived while stopped; not part of either persisted batch.
	const restored = Promise.withResolvers<boolean>();
	const later = Promise.withResolvers<boolean>();
	const resumed = run(105, [restored, later], async now => {
		switch (now) {
			case 0:
				expect(resumed.sent).toEqual([original]);
				expect(await Bun.file(status).json()).toMatchObject({
					pending: 4,
					phase: "上传中",
					lastUpload: previous.lastUpload,
					lastMessage: previous.lastMessage,
				});
				visible = 106;
				break;
			case 1000:
				expect(resumed.sent).toEqual([original]);
				expect(await Bun.file(pending).json()).toMatchObject({ ids: [101], nextIds: [102, 103, 104, 106] });
				restored.resolve(true);
				visible = 107;
				break;
			case 2000:
				expect(resumed.sent).toHaveLength(2);
				expect(await Bun.file(original).exists()).toBe(false);
				expect(await Bun.file(pending).json()).toMatchObject({ ids: [102, 103, 104], nextIds: [106, 107] });
				expect(path.basename(resumed.sent[1])).toMatch(/_102_104\.zip$/);
				expect(await Bun.file(status).json()).toMatchObject({ pending: 5, phase: "上传中" });
				later.resolve(true);
				break;
			case 3000:
				expect(resumed.sent).toHaveLength(2);
				await Bun.write(stop, "");
				break;
			default:
				throw new Error(`Service did not stop at tick ${now}`);
		}
	});
	await resumed.done;
	expect(await Bun.file(pending).json()).toMatchObject({ ids: [], nextIds: [106, 107] });
	expect(await Bun.file(resumed.sent[1]).exists()).toBe(false);
	expect(await Bun.file(status).json()).toMatchObject({
		pending: 2,
		phase: "已停止",
		lastUpload: expect.stringContaining("上传成功"),
	});
});

it("does not acknowledge an old STOR, a different upload, or a directory listing", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "log.txt");
	const target = "STOR omp_welink_1797327076176_101_103.zip\r\n";
	const done = "226 Transfer complete.\r\n";
	const offset = await Bun.write(file, target);
	const confirmation = new UploadConfirmation(offset, batchName);

	await fs.appendFile(file, done + target + "STOR omp_welink_1797327076177_104_104.zip\r\n" + done + target + "ML");
	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, "SD\r\n150 Opening data connection.\r\n" + done);
	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, target + done);
	expect(await confirmation.read(file)).toBe(true);
});

it("does not confirm a rejected upload when a late completion arrives", async () => {
	await using tmp = await TempDir.create();
	const file = tmp.join("log.txt");
	const confirmation = new UploadConfirmation(0, batchName);
	await Bun.write(file, `STOR ${batchName}\r\n150 Opening data connection.\r\n426 Transfer aborted.\r\n`);
	expect(await confirmation.read(file)).toBe(false);

	await fs.appendFile(file, "226 Transfer complete.\r\n");
	expect(await confirmation.read(file)).toBe(false);

	await fs.appendFile(file, `STOR ${batchName}\r\n226 Transfer complete.\r\n`);
	expect(await confirmation.read(file)).toBe(true);
});

it("acknowledges after more than 2 MiB of new logs and across read and poll boundaries", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "log.txt");
	const noise = ("x".repeat(254) + "\r\n").repeat(8_200);
	const boundary = 33 * 64 * 1024;
	await Bun.write(
		file,
		noise +
			"x".repeat(boundary - noise.length - 5) +
			"\nSTOR omp_welink_1797327076176_101_103.zip\r\n226 Transfer com",
	);
	const confirmation = new UploadConfirmation(0, batchName);

	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, "plete.\r\n");
	expect(await confirmation.read(file)).toBe(true);
});

function messageHistoryFixture(db: Database) {
	db.run(`CREATE TABLE RecordTab (
		RECORD_ID INTEGER PRIMARY KEY, CONTENT VARCHAR(2500), FILELIST VARCHAR(2048),
		GROUPID VARCHAR(32), GROUPNAME VARCHAR(64), SHOWTEXT VARCHAR(700), UTCSTAMP VARCHAR(32)
	)`);
	return {
		insert: db.prepare("INSERT INTO RecordTab VALUES (?, ?, ?, ?, ?, ?, ?)"),
		open: () =>
			historyReader(
				sql =>
					db
						.query(sql)
						.values()
						.map(row => row.map(value => String(value ?? ""))),
				"yellowomp",
				"C:\\Mock",
				() => {},
			),
	};
}

// RecordTab projection and three re-encoded, sanitized Windows FILELIST samples.
// IDs, timestamps, paths and message bodies are synthetic. No client database is opened.
it("reads Windows text, captioned images and image-only rows through the history queries", () => {
	using db = new Database(":memory:");
	const { insert, open } = messageHistoryFixture(db);
	insert.run(1, "<msg/>", null, "100", "yellowomp", "hello", "1700000000001");
	insert.run(2, "<msg/>", samples.original, "100", "yellowomp", "photo", "1700000000002");
	insert.run(3, "<msg/>", samples.received, "100", "yellowomp", "preview", "1700000000003");
	insert.run(4, "<msg/>", samples.imageOnly, "100", "yellowomp", null, "1700000000004");
	insert.run(5, "plain", null, "100", "yellowomp", "shown", "1700000000005");
	insert.run(6, "other", null, "200", "redomp", "other group", "1700000000006");
	const history = open();
	expect(history.tail).toBe(5);
	const ids = history.after(0);
	expect(ids).toEqual([1, 2, 3, 4, 5]);
	const messages = history.messages(ids);
	expect(messages.map(m => m.text)).toEqual(["hello", "photo", "preview", "", "shown"]);
	expect(messages[0]).toEqual({ id: 1, time: 1700000000001, text: "hello", files: "" });
	const received = "C:\\Mock\\ReceiveFiles\\sample.png";
	for (const [i, message] of messages.slice(1, 4).entries()) {
		const info = attachment(message.files);
		expect(info).toMatchObject({
			file_type: "Img",
			file_name: "sample.png",
			file_size: "123",
			file_path: i === 0 ? "C:\\Mock\\originalImgfiles\\sample.png" : received,
			file_real_save_path: received,
		});
		expect(info?.file_md5).toBeUndefined();
	}
});

it("preserves pending records when history is incomplete instead of delivering a partial batch", () => {
	using db = new Database(":memory:");
	const { insert, open } = messageHistoryFixture(db);
	insert.run(101, "<msg/>", null, "100", "yellowomp", "first", "1700000000101");
	insert.run(102, "<msg/>", null, "100", "yellowomp", "second", "1700000000102");
	const history = open();
	const pending = history.after(100);
	expect(pending).toEqual([101, 102]);

	// A row becomes unavailable between enumerating IDs and fetching their bodies.
	db.run("DELETE FROM RecordTab WHERE RECORD_ID = 101");
	expect(() => history.messages(pending)).toThrow("待发记录缺失，已保留待发编号");

	insert.run(101, "<msg/>", null, "100", "yellowomp", "first", "1700000000101");
	expect(history.messages(pending).map(({ id, text }) => [id, text])).toEqual([
		[101, "first"],
		[102, "second"],
	]);
});

function chatHistoryFixture(db: Database) {
	db.run("CREATE TABLE RecordTab (RECORD_ID INTEGER PRIMARY KEY, GROUPID TEXT, GROUPNAME TEXT)");
	const insert = db.prepare("INSERT INTO RecordTab VALUES (?, ?, ?)");
	return {
		insert,
		open: (target: "yellowomp" | "redomp" = "yellowomp") =>
			historyReader(
				sql =>
					db
						.query(sql)
						.values()
						.map(row => row.map(value => String(value ?? ""))),
				target,
				"mock-account",
				() => {},
			),
	};
}

it("uses the latest group names and preserves the matching group's full ID", () => {
	using db = new Database(":memory:");
	const { insert, open } = chatHistoryFixture(db);
	insert.run(101, "123", "yellowomp");
	insert.run(102, "912345678912345678", "old");
	insert.run(103, "123", "Yellow-OMP");
	expect(open).toThrow("当前账号找不到 yellowomp 群聊记录");
	insert.run(104, "912345678912345678", "yellowomp");
	insert.run(105, "123", "Yellow-OMP");

	const history = open();
	expect(history.group).toBe("912345678912345678");
	expect(history.groupName).toBe("yellowomp");
	expect(history.tail).toBe(104);
	expect(history.after(102)).toEqual([104]);
});

it("does not forward a group whose latest locally visible name is not redomp", () => {
	using db = new Database(":memory:");
	const { insert, open } = chatHistoryFixture(db);
	insert.run(101, "123", "redomp");
	insert.run(102, "123", "renamed");
	expect(() => open("redomp")).toThrow("当前账号找不到 redomp 群聊记录");

	insert.run(103, "456", "Red_OMP");
	insert.run(104, "123", "renamed");
	expect(open("redomp").after(102)).toEqual([103]);
});

it("rejects ambiguous latest group names instead of choosing a reply target", () => {
	using db = new Database(":memory:");
	const { insert, open } = chatHistoryFixture(db);
	insert.run(101, "123", "yellowomp");
	insert.run(102, "456", "yellowomp");
	expect(open).toThrow("找到多个 yellowomp 群");
});

it("distinguishes the masked GreeneTrans upload receipt from a data connection close", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "log.txt");
	const prefix = "<MASK> <MASK> <MASK> <MASK> <MASK> ";
	const start =
		prefix +
		"STOR omp_welink_1797327076176_101_103.zip\r\n" +
		prefix +
		"150 <MASK> <MASK> <MASK> <MASK> <MASK> <MASK> data connection.\r\n";
	const done = prefix + "226 Transfer complete.\r\n";
	const confirmation = new UploadConfirmation(0, batchName);
	await Bun.write(file, start + prefix + "226 <MASK> data connection.\r\n");
	expect(await confirmation.read(file)).toBe(false);
	await fs.appendFile(file, start + done);
	expect(await confirmation.read(file)).toBe(true);
});
