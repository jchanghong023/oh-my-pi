import { Database } from "bun:sqlite";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { ArchiveError, openArchive } from "@oh-my-pi/pi-utils/ar";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import type { PdfConverter } from "../markit/converters/pdf";
import type { AgentSession } from "../session/agent-session";
import { collect } from "./green-trans";

const mime = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

async function unpack(bytes: Uint8Array, dir: string, pdf: Pick<PdfConverter, "convert">) {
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
		const file = Bun.file(path.join(dir, String(index++) + ext));
		await Bun.write(file, (await archive.readFile(entry.path)).bytes);
		if (mimeType) images.push({ type: "image", mimeType, data: Buffer.from(await file.bytes()).toString("base64") });
		else if (ext === ".pdf") {
			const result = await pdf.convert(Buffer.from(await file.bytes()), { filename: entry.path });
			texts.push(result.markdown);
		} else texts.push(await file.text());
	}
	return { text: texts.join("\n\n"), images };
}

type Host = {
	pdf: Pick<PdfConverter, "convert">;
	session: Pick<AgentSession, "isGoalQueueIdle" | "prompt">;
	ready: () => boolean;
	received: () => void;
	warn: (message: string) => void;
};

export class WeLinkInbox {
	readonly #db: Database;
	readonly #host: Host;
	readonly #abort = new AbortController();
	#sending = false;
	#receiving = false;
	#timer?: NodeJS.Timeout;
	#errors = new Set<string>();

	constructor(filename: string, host: Host) {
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
			if (this.#timer) queueMicrotask(() => void this.deliver());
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
		const { session, ready } = this.#host;
		const active = () => !this.#abort.signal.aborted && ready();
		if (this.#sending || !active() || !session.isGoalQueueIdle()) return;
		this.#sending = true;
		try {
			while (active() && session.isGoalQueueIdle()) {
				const row = this.#db
					.query<{ id: number; zip: Uint8Array }, []>("SELECT id,zip FROM inbox ORDER BY id LIMIT 1")
					.get();
				if (!row) return;
				await using temp = await TempDir.create("omp-welink-");
				const message = await unpack(row.zip, temp.path(), this.#host.pdf).catch(error => {
					if (error instanceof ArchiveError) return undefined;
					throw error;
				});
				if (!active()) return;
				if (!message || (!message.text.trim() && !message.images.length)) {
					this.#db.query("DELETE FROM inbox WHERE id=?").run(row.id);
					continue;
				}
				if (!session.isGoalQueueIdle()) return;
				// Use the session's idle-only dispatch gate. Admission alone precedes preflight.
				await session.prompt(message.text, {
					images: message.images,
					runCommands: false,
					expandPromptTemplates: false,
					userInitiated: true,
					throwOnDrop: true,
					isStillCurrent: active,
					onGoalQueueDelivered: () => {
						this.#db.transaction(() => {
							this.#db.query("INSERT OR REPLACE INTO last_sent SELECT 1,md5 FROM inbox WHERE id=?").run(row.id);
							this.#db.query("DELETE FROM inbox WHERE id=?").run(row.id);
						})();
						this.#errors.delete("delivery");
						void temp.remove().catch(error => this.#warnOnce("cleanup", error));
					},
				});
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
