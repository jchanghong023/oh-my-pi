import * as fs from "node:fs/promises";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { format } from "@oh-my-pi/pi-utils/dates";
import { isEnoent, isFsError } from "@oh-my-pi/pi-utils/fs-error";
import { TransferError } from "./yellow-history";

export interface Message {
	id: number;
	time: number;
	text: string;
	files: string;
}

/** Only absent or explicitly empty lists are safe for plain-text commands. */
export function attachment(files: string) {
	if (!files) return;
	try {
		const raw = Buffer.from(files, "base64");
		const decoded = raw[0] === 31 && raw[1] === 139 ? Bun.gunzipSync(raw) : raw;
		const parsed = JSON.parse(new TextDecoder().decode(decoded));
		if (Array.isArray(parsed) && !parsed.length) return;
		const info = Array.isArray(parsed) ? parsed[0] : parsed;
		if (info && typeof info === "object") return info as Record<string, unknown>;
	} catch {
		// Unknown metadata must not turn a caption into a command.
	}
	return null;
}

const cachePath = /(^|[\\/])(ReceiveFiles|originalImgfiles)([\\/]|$)/i;
const originalPath = /(^|[\\/])originalImgfiles([\\/]|$)/i;
const attachmentDescriptor = /\/:um_begin\{(.*?)\}\/:um_end/s;

function ignoreUnavailableAttachment(error: unknown) {
	if (isFsError(error)) {
		const { code } = error;
		if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EBUSY") return;
	}
	throw error;
}

interface CachedFile {
	file: string;
	size: number;
	original: boolean;
}

async function cachedFile(account: string, info: Record<string, unknown>, name: string, image: boolean, md5?: string) {
	// Only the current user's WeLink receive cache is trusted, never arbitrary paths from a chat.
	const root = await fs.realpath(account);
	async function local(file: string): Promise<CachedFile | undefined> {
		const rel = path.relative(root, file);
		if (!cachePath.test(rel) || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(":")) return;
		const real = await fs.realpath(file).catch(() => undefined);
		if (!real || path.relative(root, real) !== rel) return;
		const stat = await fs.stat(real).catch(() => undefined);
		if (stat?.isFile()) return { file: real, size: stat.size, original: originalPath.test(rel) };
	}
	let direct: CachedFile | undefined;
	for (const file of [info.file_path, info.file_real_save_path]) {
		if (typeof file !== "string" || !path.isAbsolute(file)) continue;
		const match = await local(file);
		if (!match) continue;
		if (!image || match.original) return match;
		direct ??= match;
	}
	if (!name && direct) name = path.basename(direct.file);
	// Filenames are not unique across chats. Never guess a file from another cache.
	if (!md5) return direct;
	const names = new Set([name.toLowerCase()]);
	for (const ext of path.extname(name) ? [path.extname(name)] : [".jpg", ".png", ".gif", ".webp"])
		names.add((md5 + ext).toLowerCase());

	for await (const entry of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true, followSymlinks: false })) {
		if (!cachePath.test(entry) || !names.has(path.basename(entry).toLowerCase())) continue;
		if (direct && !originalPath.test(entry)) continue;
		const found = await local(path.join(root, entry));
		if (!found || found.size > 128 * 1024 * 1024) continue;
		const hash = new Bun.CryptoHasher("md5");
		try {
			for await (const chunk of Bun.file(found.file).stream()) hash.update(chunk);
		} catch (error) {
			ignoreUnavailableAttachment(error);
			continue;
		}
		if (hash.digest("hex") === md5.toLowerCase()) return found;
	}
	return direct;
}

export async function resolveAttachment(account: string, { text, files }: Pick<Message, "text" | "files">) {
	const info = attachment(files);
	if (!info) return;
	const descriptor = text.match(attachmentDescriptor)?.[1];
	const md5 =
		String(info.file_md5 ?? "").match(/^[a-f0-9]{32}$/i)?.[0] ?? descriptor?.match(/md5:\s*([a-f0-9]{32})\b/i)?.[1];
	const name = path.win32
		.basename(String(info.file_name || info.file_real_save_name || descriptor?.split("|")[3] || ""))
		.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
		.replace(/[ .]+$/, "");
	const image =
		/^(img|image|picture)$/i.test(String(info.file_type)) || /\.(jpe?g|png|gif|bmp|webp|heic|heif)$/i.test(name);
	return { image, name, found: await cachedFile(account, info, name, image, md5) };
}

export async function messageZip(account: string, messages: Message[]) {
	const entries = new Map<string, string | Uint8Array>();
	const lines: string[] = [];
	// Leave room for the transcript and ZIP headers even with incompressible files.
	let size = messages.reduce((bytes, m) => bytes + Buffer.byteLength(m.text) + 128, 256);
	for (const { id, time, text, files } of messages) {
		const stamp = "[" + format(time, "yyyy-MM-dd HH:mm:ss") + "]";
		const file = await resolveAttachment(account, { text, files });
		if (!file) {
			lines.push(text ? stamp + " " + text : stamp);
			continue;
		}
		const { image, found } = file;
		const name = file.name || (found ? path.basename(found.file) : "");
		const caption = text.replace(attachmentDescriptor, "").trim();
		if (caption && caption !== name) lines.push(stamp + " " + caption);
		const label = stamp + (image ? " [图片] " : " [文件] ");
		if (found) {
			const member = "files/" + id + "_" + name;
			const cost = found.size + 3 * Buffer.byteLength(member) + 76;
			if (found.size > 128 * 1024 * 1024 || size + cost > 256 * 1024 * 1024 || entries.size >= 9999) {
				lines.push(label + "附件超出内网收件大小限制，已跳过（" + name + "）");
				continue;
			}
			const bytes = await Bun.file(found.file).bytes().catch(ignoreUnavailableAttachment);
			if (bytes) {
				size += cost;
				entries.set(member, bytes);
				lines.push(label + member);
				continue;
			}
		}
		lines.push(label + "未取到本地文件" + (name ? "（" + name + "）" : ""));
	}
	const first = messages[0];
	const suffix = messages.length === 1 ? "" : "-" + messages[messages.length - 1].id;
	entries.set(
		"messages/" + format(first.time, "yyyy-MM-dd_HHmmss") + "_" + first.id + suffix + ".md",
		lines.join("\n") + "\n",
	);
	return encodeArchive("zip", entries);
}

function scanLine(line: string, target: boolean, filename: string) {
	// A new data command or an abort can take over the next 226 reply.
	const command = /\b(STOR|STOU|RETR|LIST|NLST|MLSD|APPE|ABOR)(?=\s|$)(?:[ \t]+(\S+))?/.exec(line);
	if (command) target = command[1] === "STOR" && command[2] === filename;
	if (/\b[45]\d\d[ -]/.test(line)) target = false;
	return target ? (line.includes("226 Transfer complete.") ? "complete" : "target") : undefined;
}

export class UploadConfirmation {
	#target = false;
	#partial = "";
	constructor(
		private offset: number,
		private readonly filename: string,
	) {}

	async read(log: string) {
		const file = Bun.file(log);
		const size = file.size;
		while (this.offset < size) {
			const end = Math.min(size, this.offset + 64 * 1024);
			// The protocol markers are ASCII in both UTF-8 and GBK logs.
			const chunk = this.#partial + (await file.slice(this.offset, end).text());
			this.offset = end;
			let start = 0;
			for (let newline = chunk.indexOf("\n"); newline >= 0; newline = chunk.indexOf("\n", start)) {
				const result = scanLine(chunk.slice(start, newline), this.#target, this.filename);
				if (result === "complete") return true;
				this.#target = result === "target";
				start = newline + 1;
			}
			this.#partial = chunk.slice(start);
		}
		// A writer can leave the latest line unterminated. Keep it for the next poll.
		return scanLine(this.#partial, this.#target, this.filename) === "complete";
	}
}

export async function upload(tool: string, zip: string, log: string, env: Record<string, string>) {
	const offset = await fs.stat(log).then(
		s => s.size,
		e => {
			if (!isEnoent(e)) throw new TransferError("无法读取 GreeneTrans 日志");
			return 0;
		},
	);
	const proc = Bun.spawn([tool, "-r", zip, "-h"], {
		env,
		windowsHide: true,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		timeout: 30000,
	});
	if ((await proc.exited) !== 0) throw new TransferError("GreeneTrans 上传工具失败或超时");
	const confirmation = new UploadConfirmation(offset, path.basename(zip));
	const end = performance.now() + 180000;
	while (performance.now() < end) {
		if (await confirmation.read(log)) return;
		await Bun.sleep(250);
	}
	throw new TransferError("GreeneTrans 上传确认超时");
}
