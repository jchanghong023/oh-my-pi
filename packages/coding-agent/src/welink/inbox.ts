import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type PdfMarkdownResult, pdfToMarkdown, renderPdfPage } from "@oh-my-pi/pi-natives";
import { IMAGE_METADATA_HEADER_BYTES, parseHeifImageMimeType } from "@oh-my-pi/pi-utils";
import { ArchiveError, openArchive } from "@oh-my-pi/pi-utils/ar";
import { withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { getAgentCacheDir, isCompanyOffline, isIntranetStorageError } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { imageBytesDecodeFailureReason, ImageInputTooLargeError, InvalidImageDataError } from "../utils/image-input";
import { loadHeifImageInput, loadTranscodedImageInput, parseTranscodedImageMimeType } from "../utils/image-loading";
import { createCollector, WeLinkInboxError } from "./green-trans";

// Never log raw errors: they can contain server replies, filenames or user content.
export function weLinkErrorCode(error: unknown): string {
	if (!(error instanceof Error)) return "unknown";
	if ("code" in error && typeof error.code === "string" && /^(?:E[A-Z0-9_]{1,40}|SQLITE_[A-Z_]+)$/.test(error.code))
		return error.code;
	return error instanceof WeLinkInboxError ? error.diagnostic : "unknown";
}

export const imageMime = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

const MAX_ARCHIVE_MEMBER_BYTES = 128 * 1024 * 1024;
const PDF_PAGE_LONG_SIDE = 874;

async function loadArchiveImage(content: Uint8Array, ext: string, filename: string, dir: string, signal: AbortSignal) {
	const detectedMimeType =
		ext === ".bmp"
			? parseTranscodedImageMimeType(content)
			: parseHeifImageMimeType(content.subarray(0, IMAGE_METADATA_HEADER_BYTES));
	if (detectedMimeType !== "image/bmp" && detectedMimeType !== "image/heic" && detectedMimeType !== "image/heif")
		return;

	const options = { path: filename, resolvedPath: filename, cwd: dir, autoResize: true, detectedMimeType };
	try {
		return detectedMimeType === "image/bmp"
			? await loadTranscodedImageInput({ ...options, sourceBytes: content })
			: await loadHeifImageInput({ ...options, maxSourceBytes: MAX_ARCHIVE_MEMBER_BYTES }, signal);
	} catch (error) {
		if (signal.aborted) throw error;
		if (error instanceof ImageInputTooLargeError || error instanceof InvalidImageDataError) return;
		if (error instanceof Error && /^Could not decode HEI[CF] image\./.test(error.message)) return;
		throw error;
	}
}

async function loadArchivePdf(
	content: Uint8Array,
	filename: string,
	texts: string[],
	images: ImageContent[],
	warn: WeLinkHost["warn"],
	signal: AbortSignal,
) {
	let pdf: PdfMarkdownResult;
	try {
		pdf = await pdfToMarkdown(content);
	} catch (error) {
		if (!(error instanceof Error && error.message.startsWith("PDF conversion failed:"))) throw error;
		logger.warn("WeLink inbox skipped PDF", { stage: "pdf", code: weLinkErrorCode(error) });
		warn("WeLink 已跳过无法解析的 PDF");
		return;
	}

	const firstImage = images.length;
	let failed = false;
	for (const page of pdf.pagesNeedingOcr) {
		signal.throwIfAborted();
		try {
			const { png } = await renderPdfPage(filename, page, PDF_PAGE_LONG_SIDE);
			images.push({ type: "image", mimeType: "image/png", data: png.toBase64() });
		} catch (error) {
			const code = weLinkErrorCode(error);
			// The native renderer also uses ERR_PDF_LOAD when it cannot read the extracted file.
			if (code === "ERR_PDF_LOAD" && error instanceof Error && error.message.startsWith("Cannot read ")) {
				images.length = firstImage;
				throw Object.assign(new Error("Cannot read extracted WeLink PDF", { cause: error }), { code: "EIO" });
			}
			if (code !== "ERR_PDF_LOAD" && code !== "ERR_PDF_RENDER" && code !== "ERR_PDF_PAGE_RANGE") {
				images.length = firstImage;
				throw error;
			}
			logger.warn("WeLink inbox skipped PDF page", { stage: "pdf", code, page });
			failed = true;
		}
	}
	if (pdf.markdown) texts.push(pdf.markdown);
	if (failed) warn("WeLink 已跳过无法转换为图片的 PDF 页面");
}

async function unpack(bytes: Uint8Array, host: WeLinkHost, signal: AbortSignal) {
	await using cleanup = new AsyncDisposableStack();
	const cache = process.platform === "linux" && isCompanyOffline() ? getAgentCacheDir() : undefined;
	let temp: TempDir | undefined;
	const archive = await openArchive(
		{ bytes, format: "zip" },
		{ limits: { maxEntries: 10000, maxMemberSize: MAX_ARCHIVE_MEMBER_BYTES } },
	);
	const images: ImageContent[] = [];
	const texts: string[] = [];
	let total = 0;
	let index = 0;
	for (const entry of archive.indexEntries()) {
		if (entry.isDirectory || entry.storage?.type === "link") continue;
		const ext = path.extname(entry.path).toLowerCase();
		const mimeType = imageMime.get(ext);
		const transcode = ext === ".bmp" || ext === ".heic" || ext === ".heif";
		if (!mimeType && !transcode && ![".txt", ".md", ".markdown", ".pdf"].includes(ext)) continue;
		total += entry.size;
		if (total > 256 * 1024 * 1024) throw new ArchiveError("WeLink expanded size exceeds 256 MiB");
		const { bytes: content } = await archive.readFile(entry.path);
		const name = String(index++) + ext;
		// Retry only this member on disk. Already converted members stay in memory.
		const writeEntry = async (root: string) => {
			if (!temp || (root && path.dirname(temp.path()) !== root)) {
				if (root) await fs.mkdir(root, { recursive: true, mode: 0o700 });
				temp = cleanup.use(await TempDir.create(path.join(root, "omp-welink-")));
			}
			const filename = temp.join(name);
			if ((await Bun.write(filename, content)) !== content.length)
				throw Object.assign(new Error("Incomplete WeLink extraction"), { code: "EIO" });
			if (transcode) return loadArchiveImage(content, ext, filename, temp.path(), signal);
			if (ext === ".pdf") await loadArchivePdf(content, filename, texts, images, host.warn, signal);
		};
		const converted = cache ? await withCacheFallback(cache, writeEntry) : await writeEntry("");
		signal.throwIfAborted();
		if (mimeType && (await imageBytesDecodeFailureReason(content, mimeType)) === null) {
			images.push({ type: "image", mimeType, data: content.toBase64() });
		} else if (converted) images.push({ type: "image", mimeType: converted.mimeType, data: converted.data });
		else if (mimeType || transcode) {
			logger.warn("WeLink inbox skipped image", { stage: "image", format: ext });
			host.warn("WeLink 已跳过无法解析的图片");
		} else if (ext !== ".pdf") texts.push(new TextDecoder().decode(content));
	}
	return { text: texts.join("\n\n"), images };
}

export type WeLinkHost = {
	send: (message: { text: string; images: ImageContent[] }, delivered: () => void) => Promise<void>;
	ready: () => boolean;
	received: () => void;
	warn: (message: string) => void;
};

export class WeLinkInbox {
	readonly #db: Database;
	readonly #host: WeLinkHost;
	readonly #abort = new AbortController();
	#downloadStage = "download";
	readonly #collect = createCollector(
		stage => {
			this.#downloadStage = stage;
		},
		{
			deleted: name => {
				if (!this.#abort.signal.aborted) this.#db.query("DELETE FROM pending_deletes WHERE name=?").run(name);
			},
			listed: present => {
				const pending = this.#db.query<{ name: string }, []>("SELECT name FROM pending_deletes").all();
				for (const { name } of pending) {
					if (!present.has(name)) this.#db.query("DELETE FROM pending_deletes WHERE name=?").run(name);
				}
			},
		},
	);
	#sending = false;
	#pendingAck?: number;
	#receiving = false;
	#timer?: NodeJS.Timeout;
	#errors = new Map<string, string>();

	constructor(filename: string, host: WeLinkHost) {
		this.#host = host;
		this.#db = new Database(filename, { create: true });
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY, md5 TEXT UNIQUE, zip BLOB NOT NULL);
			CREATE TABLE IF NOT EXISTS last_sent(id INTEGER PRIMARY KEY, md5 TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS pending_deletes(name TEXT PRIMARY KEY, md5 TEXT NOT NULL);
		`);
	}

	enqueue(bytes: Buffer, remoteName?: string) {
		const hash = Bun.MD5.hash(bytes, "hex");
		const insert = () =>
			this.#db
				.query(
					"INSERT OR IGNORE INTO inbox(md5,zip) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM last_sent WHERE md5=?)",
				)
				.run(hash, bytes, hash).changes;
		// Commit the receipt together with the ZIP, before delivery or remote deletion can run.
		const changes = remoteName
			? this.#db.transaction(() => {
					const pending = this.#db
						.query("SELECT 1 FROM pending_deletes WHERE name=? AND md5=?")
						.get(remoteName, hash);
					if (pending) return 0;
					const inserted = insert();
					this.#db.query("INSERT OR REPLACE INTO pending_deletes VALUES (?,?)").run(remoteName, hash);
					return inserted;
				})()
			: insert();
		if (changes) {
			this.#host.received();
			if (this.#timer) void this.deliver();
		}
	}

	#warnOnce(kind: string, stage: string, error: unknown) {
		if (this.#abort.signal.aborted) return;
		const code = weLinkErrorCode(error);
		const key = stage + "/" + code;
		if (this.#errors.get(kind) === key) return;
		this.#errors.set(kind, key);
		logger.warn("WeLink inbox failed", {
			kind,
			stage,
			code,
			ackOnly: kind === "delivery" && this.#pendingAck !== undefined,
		});
		const message =
			kind === "delivery" && this.#pendingAck !== undefined
				? "消息已接收，数据库写入失败，将仅重试确认"
				: error instanceof Error
					? error.message
					: String(error);
		this.#host.warn(`WeLink ${kind}: ${message}`);
	}

	#recovered(kind: string) {
		if (this.#errors.delete(kind)) logger.info("WeLink inbox recovered", { kind });
	}

	async poll(download = this.#collect) {
		if (this.#receiving || this.#abort.signal.aborted) return;
		this.#receiving = true;
		try {
			await download(this.#abort.signal, (bytes, name) => this.enqueue(bytes, name));
			this.#recovered("download");
		} catch (error) {
			this.#warnOnce("download", this.#downloadStage, error);
		} finally {
			this.#receiving = false;
		}
	}

	#flushAck() {
		const id = this.#pendingAck;
		if (id === undefined || this.#abort.signal.aborted) return;
		this.#db.transaction(() => {
			this.#db.query("INSERT OR REPLACE INTO last_sent SELECT 1,md5 FROM inbox WHERE id=?").run(id);
			this.#db.query("DELETE FROM inbox WHERE id=?").run(id);
		})();
		this.#pendingAck = undefined;
		this.#recovered("delivery");
	}

	async deliver() {
		if (this.#sending || this.#abort.signal.aborted) return;
		const ready = () => !this.#abort.signal.aborted && this.#host.ready();
		this.#sending = true;
		let stage = "ack";
		try {
			this.#flushAck();
			while (ready()) {
				stage = "queue-read";
				const row = this.#db
					.query<{ id: number; zip: Uint8Array }, []>("SELECT id,zip FROM inbox ORDER BY id LIMIT 1")
					.get();
				if (!row) return;
				stage = "unpack";
				const message = await unpack(row.zip, this.#host, this.#abort.signal).catch(error => {
					if (isIntranetStorageError(error))
						throw new WeLinkInboxError(weLinkErrorCode(error), "WeLink 解压失败，已保留消息等待重试");
					if (!(error instanceof ArchiveError)) throw error;
					logger.warn("WeLink inbox rejected ZIP", { stage, bytes: row.zip.length });
					this.#host.warn("WeLink 已丢弃损坏或超限的 ZIP（最多 10000 项，单项 128 MiB，合计 256 MiB）");
					return undefined;
				});
				if (this.#abort.signal.aborted) return;
				if (!message || (!message.text.trim() && !message.images.length)) {
					if (message)
						logger.warn("WeLink inbox discarded empty or unsupported ZIP", { stage, bytes: row.zip.length });
					stage = "discard";
					this.#db.query("DELETE FROM inbox WHERE id=?").run(row.id);
					this.#recovered("delivery");
					continue;
				}
				if (!ready()) return;
				// An idle prompt can stay pending for the whole turn. Release the sender
				// as soon as main accepts it so the next ZIP can steer that same turn.
				stage = "submit";
				const accepted = Promise.withResolvers<void>();
				const run = this.#host.send(message, () => {
					// Never throw a storage error into a live main turn or resubmit it on retry.
					this.#pendingAck = row.id;
					accepted.resolve();
				});
				await Promise.race([accepted.promise, run]);
				if (this.#pendingAck === undefined) {
					this.#warnOnce("delivery", stage, new WeLinkInboxError("not-accepted", "主会话未接收消息，将重试"));
					return;
				}
				stage = "ack";
				this.#flushAck();
				return;
			}
		} catch (error) {
			this.#warnOnce("delivery", stage, error);
		} finally {
			this.#sending = false;
		}
	}

	start() {
		const tick = () => {
			void this.poll();
			void this.deliver();
		};
		this.#timer = setInterval(tick, 3000);
		tick();
	}

	stop() {
		clearInterval(this.#timer);
		this.#abort.abort();
		this.#db.close();
	}
}
