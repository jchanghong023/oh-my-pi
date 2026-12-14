import { Database } from "bun:sqlite";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { ArchiveError, openArchive } from "@oh-my-pi/pi-utils/ar";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import type { PdfConverter } from "../markit/converters/pdf";
import { collect } from "./green-trans";

const mime = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

async function unpack(bytes: Uint8Array, dir: string, host: WeLinkHost) {
	const archive = await openArchive(
		{ bytes, format: "zip" },
		{ limits: { maxEntries: 10000, maxMemberSize: 128 * 1024 * 1024 } },
	);
	const images: ImageContent[] = [];
	const texts: string[] = [];
	let total = 0;
	let index = 0;
	for (const entry of archive.indexEntries()) {
		if (entry.isDirectory || entry.storage?.type === "link") continue;
		const ext = path.extname(entry.path).toLowerCase();
		const mimeType = mime.get(ext);
		if (!mimeType && ![".txt", ".md", ".markdown", ".pdf"].includes(ext)) continue;
		total += entry.size;
		if (total > 256 * 1024 * 1024) throw new ArchiveError("WeLink expanded size exceeds 256 MiB");
		const content = Buffer.from((await archive.readFile(entry.path)).bytes);
		await Bun.write(path.join(dir, String(index++) + ext), content);
		if (mimeType) images.push({ type: "image", mimeType, data: content.toString("base64") });
		else if (ext === ".pdf") {
			try {
				const result = await host.pdf.convert(content, { filename: entry.path });
				texts.push(result.markdown);
			} catch (error) {
				if (!(error instanceof Error && error.message.startsWith("PDF conversion failed:"))) throw error;
				host.warn("WeLink 已跳过无法解析的 PDF");
			}
		} else texts.push(new TextDecoder().decode(content));
	}
	return { text: texts.join("\n\n"), images };
}

export type WeLinkHost = {
	pdf: Pick<PdfConverter, "convert">;
	send: (message: { text: string; images: ImageContent[] }, delivered: () => void) => Promise<void>;
	ready: () => boolean;
	received: () => void;
	warn: (message: string) => void;
};

export class WeLinkInbox {
	readonly #db: Database;
	readonly #host: WeLinkHost;
	readonly #abort = new AbortController();
	#sending = false;
	#receiving = false;
	#timer?: NodeJS.Timeout;
	#errors = new Set<string>();

	constructor(filename: string, host: WeLinkHost) {
		this.#host = host;
		this.#db = new Database(filename, { create: true });
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY, md5 TEXT UNIQUE, zip BLOB NOT NULL);
			CREATE TABLE IF NOT EXISTS last_sent(id INTEGER PRIMARY KEY, md5 TEXT NOT NULL);
		`);
	}

	enqueue(bytes: Buffer) {
		const hash = Bun.MD5.hash(bytes, "hex");
		const result = this.#db
			.query(
				"INSERT OR IGNORE INTO inbox(md5,zip) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM last_sent WHERE md5=?)",
			)
			.run(hash, bytes, hash);
		if (result.changes) {
			this.#host.received();
			if (this.#timer) void this.deliver();
		}
	}

	#warnOnce(kind: string, error: unknown) {
		if (this.#abort.signal.aborted || this.#errors.has(kind)) return;
		this.#errors.add(kind);
		this.#host.warn(`WeLink ${kind}: ${error instanceof Error ? error.message : String(error)}`);
	}

	async poll(download = collect) {
		if (this.#receiving || this.#abort.signal.aborted) return;
		this.#receiving = true;
		try {
			await download(this.#abort.signal, bytes => this.enqueue(bytes));
			this.#errors.delete("download");
		} catch (error) {
			this.#warnOnce("download", error);
		} finally {
			this.#receiving = false;
		}
	}

	async deliver() {
		if (this.#sending) return;
		const ready = () => !this.#abort.signal.aborted && this.#host.ready();
		this.#sending = true;
		try {
			while (ready()) {
				const row = this.#db
					.query<{ id: number; zip: Uint8Array }, []>("SELECT id,zip FROM inbox ORDER BY id LIMIT 1")
					.get();
				if (!row) return;
				await using temp = await TempDir.create("omp-welink-");
				const message = await unpack(row.zip, temp.path(), this.#host).catch(error => {
					if (!(error instanceof ArchiveError)) throw error;
					this.#host.warn("WeLink 已丢弃损坏或超限的 ZIP（最多 10000 项，单项 128 MiB，合计 256 MiB）");
					return undefined;
				});
				if (this.#abort.signal.aborted) return;
				if (!message || (!message.text.trim() && !message.images.length)) {
					this.#db.query("DELETE FROM inbox WHERE id=?").run(row.id);
					continue;
				}
				if (!ready()) return;
				// An idle prompt can stay pending for the whole turn. Release the sender
				// as soon as main accepts it so the next ZIP can steer that same turn.
				const accepted = Promise.withResolvers<void>();
				const run = this.#host.send(message, () => {
					this.#db.transaction(() => {
						this.#db.query("INSERT OR REPLACE INTO last_sent SELECT 1,md5 FROM inbox WHERE id=?").run(row.id);
						this.#db.query("DELETE FROM inbox WHERE id=?").run(row.id);
					})();
					this.#errors.delete("delivery");
					accepted.resolve();
				});
				await Promise.race([accepted.promise, run]);
				return;
			}
		} catch (error) {
			this.#warnOnce("delivery", error);
		} finally {
			this.#sending = false;
		}
	}

	start() {
		const tick = () => {
			void this.poll();
			void this.deliver();
		};
		this.#timer = setInterval(tick, 5000);
		tick();
	}

	stop() {
		clearInterval(this.#timer);
		this.#abort.abort();
		this.#db.close();
	}
}
