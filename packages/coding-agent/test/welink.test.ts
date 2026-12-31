import { Database } from "bun:sqlite";
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Duplex } from "node:stream";
import { scheduler } from "node:timers/promises";
import * as tls from "node:tls";
import * as piNatives from "@oh-my-pi/pi-natives";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { createCollector, parseConfig } from "../src/welink/green-trans";
import { WeLinkInbox, type WeLinkHost } from "../src/welink/inbox";

async function zip(text: string) {
	return Buffer.from(await encodeArchive("zip", [["nested/task.md", text]]));
}

function bmp(width: number, height: number): Buffer {
	// 24-bit black pixels; BMP rows are padded to a multiple of four bytes.
	const data = Buffer.alloc(54 + Math.ceil((width * 3) / 4) * 4 * height);
	data.write("BM");
	data.writeUInt32LE(data.length, 2);
	data.writeUInt32LE(54, 10);
	data.writeUInt32LE(40, 14);
	data.writeInt32LE(width, 18);
	data.writeInt32LE(height, 22);
	data.writeUInt16LE(1, 26);
	data.writeUInt16LE(24, 28);
	data.writeUInt32LE(data.length - 54, 34);
	return data;
}

function attachmentPdf(scanned: boolean) {
	const content = scanned
		? "q 200 0 0 200 0 0 cm /Scan Do Q"
		: `BT /F1 8 Tf 12 TL 12 180 Td (PDF text) Tj ${"T* (The report contains a full line of text.) Tj ".repeat(6)}ET`;
	const resources = scanned ? "/XObject << /Scan 5 0 R >>" : "/Font << /F1 5 0 R >>";
	const pixels = scanned ? `${"FF0000".repeat(64 * 64)}>` : "";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << ${resources} >> /Contents 4 0 R >>`,
		`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		scanned
			? `<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`
			: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const start = pdf.length;
	return Buffer.from(
		`${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
	);
}

function host(send: WeLinkHost["send"]): WeLinkHost {
	return {
		send,
		ready: () => true,
		received: () => {},
		warn: (_message: string) => {},
	};
}

it("keeps password colons and decodes only the login name", () => {
	expect(parseConfig("user: dXNlcg==\r\npwd: p: a\r\nignored\r\nhost: gateway\r\n")).toEqual({
		user: "user",
		password: "p: a",
		host: "gateway",
	});
	expect(() => parseConfig("user: dXNlcg==")).toThrow();
});

it("logs offline failures once per stage and code until recovery without recording private data", async () => {
	await using tmp = await TempDir.create();
	const inbox = new WeLinkInbox(
		":memory:",
		host(async () => {
			throw new Error("private prompt");
		}),
	);
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const info = vi.spyOn(logger, "info").mockImplementation(() => {});
	const home = vi.spyOn(os, "homedir").mockReturnValue(tmp.path());
	try {
		await inbox.poll();
		await inbox.poll();
		expect(warn.mock.calls).toEqual([
			["WeLink inbox failed", expect.objectContaining({ stage: "config", code: "ENOENT" })],
		]);
		await Bun.write(path.join(tmp.path(), ".getsconfig"), "invalid private credentials");
		await inbox.poll();
		expect(warn.mock.calls[1]?.[1]).toMatchObject({ stage: "config", code: "invalid-config" });
		await inbox.poll(async () => {});
		expect(info).toHaveBeenCalledWith("WeLink inbox recovered", { kind: "download" });
		await inbox.poll();
		expect(warn).toHaveBeenCalledTimes(3);
		await inbox.poll(async (_, save) => save(await zip("private message")));
		await inbox.deliver();
		expect(warn.mock.calls.at(-1)?.[1]).toMatchObject({ stage: "submit", ackOnly: false });
		expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toContain("private");
		expect(JSON.stringify(warn.mock.calls)).not.toContain(tmp.path());
	} finally {
		home.mockRestore();
		info.mockRestore();
		warn.mockRestore();
		inbox.stop();
	}
});

it("continues receiving during a blocked turn, retries a failed head and deduplicates across restart", async () => {
	await using tmp = await TempDir.create();
	const db = path.join(tmp.path(), "queue.db");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const failed = new WeLinkInbox(
		db,
		host(async () => {
			started.resolve();
			await release.promise;
			throw new Error("preflight failed");
		}),
	);
	const a = await zip("A"),
		b = await zip("B"),
		c = await zip("C");
	failed.enqueue(a);
	const pending = failed.deliver();
	await started.promise;
	for (const bytes of [a, b, c, b]) await failed.poll(async (_, save) => save(bytes));
	release.resolve();
	await pending;
	failed.stop();
	const sent: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	const inbox = new WeLinkInbox(db, ui);
	ui.ready = () => false;
	await inbox.deliver();
	expect(sent).toEqual([]);
	ui.ready = () => true;
	for (let i = 0; i < 4; i++) await inbox.deliver();
	inbox.stop();
	const restarted = new WeLinkInbox(db, ui);
	restarted.enqueue(c);
	await restarted.deliver();
	restarted.stop();
	expect(sent).toEqual(["A", "B", "C"]);
});

it("keeps receipts in order when startup stops before the working directory is ready", async () => {
	await using tmp = await TempDir.create();
	const db = path.join(tmp.path(), "queue.db");
	const sent: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	ui.ready = () => false;
	const inbox = new WeLinkInbox(db, ui);
	inbox.enqueue(await zip("A"));
	await inbox.poll(async (_, save) => save(await zip("B")));
	await inbox.deliver();
	inbox.stop();
	ui.ready = () => true;
	await inbox.deliver();
	expect(sent).toEqual([]);
	const restarted = new WeLinkInbox(db, ui);
	try {
		await restarted.deliver();
		await restarted.deliver();
		expect(sent).toEqual(["A", "B"]);
	} finally {
		restarted.stop();
	}
});

it("retries only the acknowledgement when a SQLite write lock outlasts main acceptance", async () => {
	await using tmp = await TempDir.create();
	const file = path.join(tmp.path(), "queue.db");
	const sent: string[] = [];
	const warnings: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	ui.warn = message => warnings.push(message);
	const inbox = new WeLinkInbox(file, ui);
	const other = new Database(file);
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		const a = await zip("A");
		inbox.enqueue(a);
		other.exec("BEGIN IMMEDIATE");
		await inbox.deliver();
		await inbox.deliver();
		expect(sent).toEqual(["A"]);
		expect(warnings).toHaveLength(1);
		expect(warn.mock.calls).toEqual([
			["WeLink inbox failed", expect.objectContaining({ stage: "ack", code: "SQLITE_BUSY", ackOnly: true })],
		]);
		other.exec("ROLLBACK");
		inbox.enqueue(await zip("B"));
		await inbox.deliver();
		await inbox.deliver();
		expect(sent).toEqual(["A", "B"]);
		expect(other.query("SELECT COUNT(*) AS n FROM inbox").get()).toEqual({ n: 0 });
	} finally {
		warn.mockRestore();
		other.close();
		inbox.stop();
	}
});

it.skipIf(process.platform !== "linux" || !dirs.isCompanyOffline())(
	"extracts under the selected OMP cache and cleans up on acceptance",
	async () => {
		const create = vi.spyOn(TempDir, "create");
		const inbox = new WeLinkInbox(
			":memory:",
			host(async (_, delivered) => delivered()),
		);
		try {
			inbox.enqueue(await zip("task"));
			await inbox.deliver();
			const temp = await create.mock.results[0].value;
			if (!(temp instanceof TempDir)) throw new Error("Expected a WeLink extraction directory");
			expect(path.dirname(temp.path())).toBe(dirs.getAgentCacheDir());
			await expect(fs.stat(temp.path())).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			create.mockRestore();
			inbox.stop();
		}
	},
);

it.skipIf(process.platform !== "linux")(
	"retries a queued ZIP in the persistent cache after a directory failure",
	async () => {
		await using home = await TempDir.create();
		const cache = path.join(home.path(), "agent", "cache");
		const blocked = path.join(home.path(), "blocked");
		await Bun.write(blocked, "not a directory");
		const sent: string[] = [];
		const receiver = host(async ({ text }, delivered) => {
			sent.push(text);
			delivered();
		});
		const warn = vi.spyOn(receiver, "warn");
		const inbox = new WeLinkInbox(":memory:", receiver);
		const offline = vi.spyOn(dirs, "isCompanyOffline").mockReturnValue(true);
		const location = vi.spyOn(dirs, "getAgentCacheDir").mockReturnValue(path.join(blocked, "shared"));
		const fallback = vi.spyOn(dirs, "intranetFallbackPath").mockReturnValue(path.join(blocked, "persistent"));
		try {
			inbox.enqueue(await zip("task"));
			await inbox.deliver();
			await inbox.deliver();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).not.toContain(home.path());
			expect(sent).toEqual([]);
			fallback.mockReturnValue(cache);
			await inbox.deliver();
			await inbox.deliver();
			expect(sent).toEqual(["task"]);
			expect(await fs.readdir(cache)).toEqual([]);
		} finally {
			fallback.mockRestore();
			location.mockRestore();
			offline.mockRestore();
			warn.mockRestore();
			inbox.stop();
		}
	},
);

it.skipIf(process.platform !== "linux")(
	"continues a partially extracted ZIP on disk without repeating conversion or losing a BMP",
	async () => {
		await using home = await TempDir.create();
		const shared = home.join("shared");
		const persistent = home.join("persistent");
		const sent: Parameters<WeLinkHost["send"]>[0][] = [];
		const receiver = host(async (message, delivered) => {
			sent.push(message);
			delivered();
		});
		const inbox = new WeLinkInbox(":memory:", receiver);
		inbox.enqueue(
			Buffer.from(
				await encodeArchive("zip", [
					["a.pdf", "first"],
					["picture.bmp", bmp(1, 1)],
					["b.txt", "second"],
				]),
			),
		);
		const offline = vi.spyOn(dirs, "isCompanyOffline").mockReturnValue(true);
		const location = vi.spyOn(dirs, "getAgentCacheDir").mockReturnValue(shared);
		const fallback = vi.spyOn(dirs, "intranetFallbackPath").mockReturnValue(persistent);
		const write = vi.spyOn(Bun, "write");
		const bunFile = Bun.file.bind(Bun);
		const file = vi.spyOn(Bun, "file").mockImplementation((source, options) => {
			const result = bunFile(source as string, options);
			if (typeof source === "string" && source.startsWith(persistent + path.sep) && source.endsWith(".bmp")) {
				result.bytes = async () => {
					throw Object.assign(new Error("cache read failed"), { code: "EIO" });
				};
			}
			return result;
		});
		const convert = vi.spyOn(piNatives, "pdfToMarkdown").mockImplementation(async () => {
			write.mockRejectedValueOnce(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
			return { markdown: "first", pageCount: 1, pagesNeedingOcr: [], hasEncodingIssues: false };
		});
		try {
			await inbox.deliver();
			await inbox.deliver();
			expect(sent).toEqual([
				{
					text: "first\n\nsecond",
					images: [{ type: "image", mimeType: expect.stringMatching(/^image\//), data: expect.any(String) }],
				},
			]);
			expect(convert).toHaveBeenCalledTimes(1);
			expect(await fs.readdir(shared)).toEqual([]);
			expect(await fs.readdir(persistent)).toEqual([]);
		} finally {
			convert.mockRestore();
			file.mockRestore();
			write.mockRestore();
			fallback.mockRestore();
			location.mockRestore();
			offline.mockRestore();
			inbox.stop();
		}
	},
);

it("discards broken and unsupported ZIPs and sends nested supported files in one main prompt", async () => {
	const sent: Parameters<WeLinkHost["send"]>[0][] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async (message, delivered) => {
			sent.push(message);
			delivered();
		}),
	);
	inbox.enqueue(Buffer.alloc(0));
	inbox.enqueue(Buffer.from("broken"));
	inbox.enqueue(Buffer.from(await encodeArchive("zip", [["no.bin", "ignore"]])));
	inbox.enqueue(Buffer.from(await encodeArchive("zip", [["bad.png", "png"]])));
	const png = await new Bun.Image(bmp(8, 8)).png().bytes();
	inbox.enqueue(
		Buffer.from(
			await encodeArchive("zip", [
				["x.md", "question"],
				["sub/y.TXT", "context"],
				["x.pdf", attachmentPdf(false)],
				["sub/image.PNG", png],
				["sub/truncated.png", png.subarray(0, 33)],
				["other.bin", "ignore"],
			]),
		),
	);
	await inbox.deliver();
	await inbox.deliver();
	inbox.stop();
	expect(sent).toHaveLength(1);
	expect(sent[0].text).toContain("question");
	expect(sent[0].text).toContain("context");
	expect(sent[0].text).toContain("PDF text");
	expect(sent[0].images).toEqual([{ type: "image", mimeType: "image/png", data: png.toBase64() }]);
});

it("delivers BMP attachments over 20 MiB and reports an unrecognizable HEIF without dropping the batch", async () => {
	// This real 4K BMP exceeds the 20 MiB model input cap but fits the ZIP member cap.
	const picture = bmp(3840, 2160);
	// A truncated HEIF ftyp box has no brand; decoding must not depend on ffmpeg.
	const truncatedHeif = Buffer.from("0000002466747970", "hex");
	const text = "[图片] files/101_photo.HEIF\n[图片] files/102_photo.BMP";
	const sent: Parameters<WeLinkHost["send"]>[0][] = [];
	const warnings: string[] = [];
	const ui = host(async (message, delivered) => {
		sent.push(message);
		delivered();
	});
	ui.warn = message => warnings.push(message);
	const inbox = new WeLinkInbox(":memory:", ui);
	try {
		inbox.enqueue(
			Buffer.from(
				await encodeArchive("zip", [
					["files/101_photo.HEIF", truncatedHeif],
					["files/102_photo.BMP", picture],
					["messages/batch.md", text],
				]),
			),
		);
		await inbox.deliver();
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toContain(text);
		expect(sent[0].images).toHaveLength(1);
		const [image] = sent[0].images;
		const imageBytes = Buffer.from(image.data, "base64");
		expect(parseImageMetadata(imageBytes)).toMatchObject({ mimeType: image.mimeType });
		expect(imageBytes.byteLength).toBeLessThanOrEqual(20 * 1024 * 1024);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("图片");
	} finally {
		inbox.stop();
	}
});

it("keeps a scanned-only PDF queued until a storage read succeeds, then delivers a page image", async () => {
	const sent: Parameters<WeLinkHost["send"]>[0][] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async (message, delivered) => {
			sent.push(message);
			delivered();
		}),
	);
	const offline = vi.spyOn(dirs, "isCompanyOffline").mockReturnValue(false);
	const renderer = vi.spyOn(piNatives, "renderPdfPage").mockRejectedValueOnce(
		Object.assign(new Error("Cannot read extracted file: Input/output error (os error 5)"), {
			code: "ERR_PDF_LOAD",
		}),
	);
	try {
		inbox.enqueue(Buffer.from(await encodeArchive("zip", [["scan.pdf", attachmentPdf(true)]])));
		await inbox.deliver();
		expect(sent).toEqual([]);
		await inbox.deliver();
		await inbox.deliver();
		expect(sent).toHaveLength(1);
		expect(sent[0].images).toHaveLength(1);
		const [image] = sent[0].images;
		expect(parseImageMetadata(Buffer.from(image.data, "base64"))).toMatchObject({ mimeType: "image/png" });
		expect(sent[0].text).not.toContain(":page");
	} finally {
		renderer.mockRestore();
		offline.mockRestore();
		inbox.stop();
	}
});

it("skips unreadable PDFs without losing adjacent files or blocking later tasks", async () => {
	const sent: string[] = [];
	const warnings: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	ui.warn = message => warnings.push(message);
	const inbox = new WeLinkInbox(":memory:", ui);
	inbox.enqueue(Buffer.from(await encodeArchive("zip", [["bad.pdf", "bad"]])));
	inbox.enqueue(
		Buffer.from(
			await encodeArchive("zip", [
				["bad.pdf", "bad"],
				["task.md", "A"],
			]),
		),
	);
	inbox.enqueue(await zip("B"));
	await inbox.deliver();
	await inbox.deliver();
	inbox.stop();
	expect(sent).toEqual(["A", "B"]);
	expect(warnings).toHaveLength(2);
});

it("keeps an image-only prompt until dispatch and never retries a dispatched turn after model failure", async () => {
	const attempts: string[] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async ({ text, images }, delivered) => {
			attempts.push(text + images[0].data);
			if (attempts.length === 1) return;
			delivered();
			throw new Error("model failed after dispatch");
		}),
	);
	const jpeg = await new Bun.Image(bmp(8, 8)).jpeg().bytes();
	const picture = Buffer.from(await encodeArchive("zip", [["only.jpg", jpeg]]));
	inbox.enqueue(picture);
	await inbox.deliver();
	await inbox.deliver();
	inbox.enqueue(picture);
	await inbox.deliver();
	inbox.stop();
	expect(attempts).toEqual([jpeg.toBase64(), jpeg.toBase64()]);
});

it("does not overlap downloads and cancels polling on stop", async () => {
	let calls = 0;
	const inbox = new WeLinkInbox(
		":memory:",
		host(async () => {}),
	);
	const download = async (signal: AbortSignal) => {
		calls++;
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	};
	const pending = inbox.poll(download);
	await inbox.poll(async () => {
		calls++;
	});
	inbox.stop();
	await pending;
	await inbox.poll(async () => {
		calls++;
	});
	expect(calls).toBe(1);
});

it("reuses healthy FTPS sessions and protects slow transfers, timeouts and shutdown", async () => {
	await using home = await TempDir.create();
	await Bun.write(path.join(home.path(), ".getsconfig"), "user: dXNlcg==\npwd: secret\nignored\nhost: test.invalid");
	const abort = new AbortController();
	const commands: string[] = [];
	const controls: Duplex[] = [];
	const a = "omp_welink_1797327076177_99_99.zip";
	const b = "omp_welink_1797327076176_501_503.zip";
	const list = (name: string, size: number) => `Size=${size};Modify=20261215173100;Type=file; ${name}\r\n`;
	let listing = "";
	let payload = "";
	const payloads = new Map<string, string | Buffer>([[b, "second"]]);
	let refusedName: string | undefined;
	let refusedCode = "550";
	let listReply = "150\r\n226";
	let reply = "150\r\n226";
	let data: Duplex;
	let receiving = Promise.withResolvers<Duplex>();
	let now = 0;
	const timeouts = new Set<() => void>();
	const advance = (ms: number) => {
		now += ms;
		for (const timeout of timeouts) timeout();
	};
	const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home.path());
	const dial = vi.spyOn(tls, "connect").mockImplementation(options => {
		const control = typeof options === "object" && options.port === 8001;
		let idleMs = 0;
		let activity = now;
		const socket = new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				activity = now;
				const request = chunk.toString().trim();
				const [verb, name] = request.split(" ");
				commands.push(verb === "RETR" || verb === "DELE" ? request : verb);
				if (verb === "MLSD" || verb === "RETR") {
					const result = verb === "MLSD" ? listReply : reply;
					if (result !== "150") {
						data.push(verb === "MLSD" ? listing : (payloads.get(name) ?? payload));
						data.push(null);
					}
					this.push(result + "\r\n");
					done();
					return;
				}
				const response: Record<string, string> = {
					USER: "331",
					PASS: "230",
					PASV: "227 (10,0,0,1,4,1)",
					DELE: name === refusedName ? refusedCode : "250",
				};
				this.push((response[verb] ?? "200") + "\r\n");
				done();
			},
		});
		const timeout = () => {
			if (idleMs && !socket.destroyed && now - activity >= idleMs) socket.emit("timeout");
		};
		timeouts.add(timeout);
		socket.once("close", () => timeouts.delete(timeout));
		const push = socket.push.bind(socket);
		socket.push = (chunk, encoding) => {
			activity = now;
			return push(chunk, encoding);
		};
		if (control) {
			controls.push(socket);
			socket.push("220\r\n");
		} else {
			data = socket;
		}
		return Object.assign(socket, {
			setTimeout(ms: number, callback?: () => void) {
				idleMs = ms;
				activity = now;
				if (callback) socket.once("timeout", callback);
				return socket;
			},
		}) as unknown as tls.TLSSocket;
	});
	try {
		const stages: string[] = [];
		const collect = createCollector(stage => {
			stages.push(stage);
			if (stage === "transfer" && reply === "150" && commands.at(-1)?.startsWith("RETR ")) receiving.resolve(data);
		});
		const saved: string[] = [];
		const poll = () =>
			collect(abort.signal, bytes => {
				saved.push(bytes.toString());
			});
		await poll();
		listing = list(a, 0);
		await poll();
		expect(saved).toEqual([]);
		expect(commands.some(c => c.startsWith("DELE"))).toBe(false);
		await poll();
		expect(saved).toEqual([""]);
		// A gap, a missing Size and a known oversized ZIP must not hold up either batch.
		listing =
			list(b, 6) +
			"Type=file; omp_welink_1797327076178_120_120.zip\r\n" +
			list("omp_welink_1797327076179_100_100.zip", 256 * 1024 * 1024 + 1) +
			list("omp_welink.zip", 0) +
			list(a + ".part", 0) +
			list(a, 3);
		payload = "zip";
		await poll();
		expect(saved).toEqual(["", "zip", "second"]);
		expect(commands.filter(c => /^(RETR|DELE) /.test(c))).toEqual([
			`RETR ${a}`,
			`RETR ${a}`,
			`DELE ${a}`,
			`RETR ${a}`,
			`DELE ${a}`,
			`RETR ${b}`,
			`DELE ${b}`,
		]);
		reply = "550";
		await poll();
		expect(controls).toHaveLength(1);
		reply = "421";
		await expect(poll()).rejects.toMatchObject({ diagnostic: "FTP_421" });
		expect(stages.at(-1)).toBe("RETR");
		expect(stages.join(" ")).not.toMatch(/user|secret|test\.invalid/);
		expect(controls[0].destroyed).toBe(true);
		reply = "150\r\n226";
		listing = list(a, 4);
		await expect(poll()).rejects.toMatchObject({ diagnostic: "size-mismatch" });
		expect(saved).toEqual(["", "zip", "second"]);
		listing = list(a, 3);
		await expect(
			collect(abort.signal, () => {
				throw new Error("disk full");
			}),
		).rejects.toThrow("disk full");
		expect(stages.at(-1)).toBe("persist");
		expect(commands.filter(verb => verb.startsWith("DELE "))).toHaveLength(3);
		expect(controls[2].destroyed).toBe(true);

		const saving = Promise.withResolvers<void>();
		const persisted = Promise.withResolvers<void>();
		const retry = collect(abort.signal, async bytes => {
			saving.resolve();
			await persisted.promise;
			saved.push(bytes.toString());
		});
		try {
			await saving.promise;
			await scheduler.yield();
			expect(commands.at(-1)).toBe(`RETR ${a}`);
		} finally {
			persisted.resolve();
			await retry;
		}
		expect(commands.at(-1)).toBe(`DELE ${a}`);
		const deletes = () => commands.filter(verb => verb.startsWith("DELE ")).length;
		const previousDeletes = deletes();
		const beginTransfer = async () => {
			reply = "150";
			receiving = Promise.withResolvers<Duplex>();
			const outcome = poll().then(
				() => undefined,
				(error: unknown) => error,
			);
			const socket = await receiving.promise;
			return { socket, control: controls.at(-1)!, outcome };
		};

		const slow = await beginTransfer();
		slow.socket.push("z");
		advance(20_000);
		slow.socket.push("i");
		advance(20_000);
		expect(slow.control.destroyed).toBe(false);
		expect(slow.socket.destroyed).toBe(false);
		slow.socket.push("p");
		slow.socket.push(null);
		slow.control.push("226\r\n");
		expect(await slow.outcome).toBeUndefined();
		expect(deletes()).toBe(previousDeletes + 1);

		const stalled = await beginTransfer();
		stalled.socket.push("z");
		advance(30_000);
		expect(stalled.socket.destroyed).toBe(true);
		expect(await stalled.outcome).toMatchObject({ diagnostic: "timeout" });
		expect(stalled.control.destroyed).toBe(true);

		const noFinalReply = await beginTransfer();
		noFinalReply.socket.push("zip");
		noFinalReply.socket.push(null);
		await scheduler.yield();
		advance(30_000);
		expect(noFinalReply.control.destroyed).toBe(true);
		expect(await noFinalReply.outcome).toMatchObject({ diagnostic: "timeout" });

		const quitting = await beginTransfer();
		abort.abort();
		expect(quitting.socket.destroyed).toBe(true);
		expect(quitting.control.destroyed).toBe(true);
		expect(await quitting.outcome).toBeInstanceOf(Error);
		expect(saved).toEqual(["", "zip", "second", "zip", "zip"]);
		expect(deletes()).toBe(previousDeletes + 1);

		const lower = "omp_welink_1797327076177_9007199254740992_9007199254740992.zip";
		const higher = "omp_welink_1797327076177_9007199254740993_9007199254740993.zip";
		const anotherEmpty = "omp_welink_1797327076177_101_101.zip";
		const conflict = "omp_welink_1797327076177_102_102.zip";
		const invalidType = "omp_welink_1797327076177_103_103.zip";
		const reversed = "omp_welink_1797327076177_9007199254740993_9007199254740992.zip";
		payloads.set(a, "");
		payloads.set(anotherEmpty, "");
		payloads.set(lower, "low");
		payloads.set(higher, "high");
		const emptyBatches = list(anotherEmpty, 0) + list(a, 0);
		listing =
			list(higher, 4) +
			`Size=3;sIZE=4;Type=file; ${conflict}\r\n` +
			`Size=3;Type=file;TYPE=dir; ${invalidType}\r\n` +
			`Size=003;SIZE=3;Type=File;TYPE=file; ${lower}\r\n` +
			list(reversed, 3) +
			emptyBatches;
		reply = "150\r\n226";
		refusedName = lower;
		const retrying = new AbortController();
		const collectAgain = createCollector();
		const persistedBatches: string[] = [];
		const round = () =>
			collectAgain(retrying.signal, bytes => {
				persistedBatches.push(bytes.toString());
			});
		const transferCommands = () => commands.filter(c => /^(?:RETR|DELE) /.test(c));
		try {
			const first = transferCommands().length;
			await expect(round()).rejects.toMatchObject({ diagnostic: "FTP_550" });
			expect(transferCommands().slice(first)).toEqual([
				`RETR ${a}`,
				`RETR ${anotherEmpty}`,
				`RETR ${lower}`,
				`DELE ${lower}`,
				`RETR ${higher}`,
				`DELE ${higher}`,
			]);
			expect(persistedBatches).toEqual(["low", "high"]);
			const connectionCount = controls.length;
			listing = emptyBatches + list(lower, 3);
			await expect(round()).rejects.toMatchObject({ diagnostic: "FTP_550" });
			expect(transferCommands().slice(first + 6)).toEqual([
				`RETR ${a}`,
				`DELE ${a}`,
				`RETR ${anotherEmpty}`,
				`DELE ${anotherEmpty}`,
				`RETR ${lower}`,
				`DELE ${lower}`,
			]);
			expect(controls).toHaveLength(connectionCount);
			expect(persistedBatches).toEqual(["low", "high", "", "", "low"]);

			listing = emptyBatches;
			const reposted = transferCommands().length;
			await round();
			expect(transferCommands().slice(reposted)).toEqual([`RETR ${a}`, `RETR ${anotherEmpty}`]);

			listing = "";
			await round();
			listing = emptyBatches;
			const afterAbsence = transferCommands().length;
			await round();
			expect(transferCommands().slice(afterAbsence)).toEqual([`RETR ${a}`, `RETR ${anotherEmpty}`]);
		} finally {
			retrying.abort();
		}

		const firstZip = await zip("A");
		const secondZip = await zip("B");
		payloads.set(a, firstZip);
		payloads.set(b, secondZip);
		refusedName = a;
		listing = list(a, firstZip.length) + list(b, secondZip.length);
		const deliveredBatches: string[] = [];
		const receiver = host(async ({ text }, delivered) => {
			deliveredBatches.push(text);
			delivered();
		});
		const database = home.join("inbox.sqlite");
		const inbox = new WeLinkInbox(database, receiver);
		try {
			await inbox.poll();
			await inbox.deliver();
			await inbox.deliver();
			expect(deliveredBatches).toEqual(["A", "B"]);
			listing = list(a, firstZip.length);
			await inbox.poll();
			await inbox.deliver();
			expect(deliveredBatches).toEqual(["A", "B"]);
		} finally {
			inbox.stop();
		}

		const restarted = new WeLinkInbox(database, receiver);
		try {
			await restarted.poll();
			await restarted.deliver();
			expect(deliveredBatches).toEqual(["A", "B"]);
			refusedName = undefined;
			await restarted.poll();
			await restarted.deliver();
			expect(deliveredBatches).toEqual(["A", "B"]);
			// An actual re-upload after successful cleanup is no longer pending.
			await restarted.poll();
			await restarted.deliver();
			expect(deliveredBatches).toEqual(["A", "B", "A"]);

			refusedName = a;
			await restarted.poll();
			restarted.enqueue(secondZip);
			await restarted.deliver();
			// Neither a failed listing nor a listed entry with no Size proves absence.
			listing = "";
			listReply = "150\r\n426";
			await restarted.poll();
			listReply = "150\r\n226";
			listing = `Type=file; ${a}\r\n`;
			await restarted.poll();
			listing = list(a, firstZip.length);
			// Simulate a lost deletion acknowledgment followed by a complete listing without A.
			refusedCode = "421";
			await restarted.poll();
			await restarted.deliver();
			expect(deliveredBatches).toEqual(["A", "B", "A", "B"]);

			listing = "";
			await restarted.poll();
			listing = list(a, firstZip.length);
			refusedName = undefined;
			await restarted.poll();
			await restarted.deliver();
			expect(deliveredBatches).toEqual(["A", "B", "A", "B", "A"]);
		} finally {
			restarted.stop();
		}
	} finally {
		abort.abort();
		dial.mockRestore();
		homeSpy.mockRestore();
	}
});
