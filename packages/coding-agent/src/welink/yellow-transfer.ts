import * as fs from "node:fs/promises";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { format } from "@oh-my-pi/pi-utils/dates";
import { isEnoent, isFsError } from "@oh-my-pi/pi-utils/fs-error";
import { dlopen, ptr } from "bun:ffi";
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

const maxMemberBytes = 128 * 1024 * 1024;
const maxBatchBytes = 256 * 1024 * 1024;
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
		if (!found || found.size > maxMemberBytes) continue;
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

interface PendingAttachment {
	index: number;
	found: CachedFile;
	member: string;
	reference: string;
	missing: string;
}

export async function messageZip(account: string, messages: Message[]) {
	const lines: string[] = [];
	const pending: PendingAttachment[] = [];
	const descriptions = new Map<number, string>();
	// Reserve every line, including later captions and skipped files, before admitting any attachment.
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
		const index = lines.length;
		const missing = label + "未取到本地文件";
		const description = found ? label + "附件超出内网收件大小限制，已跳过" : missing;
		const detail = name ? "（" + name + "）" : "";
		lines.push(description + detail);
		if (detail) descriptions.set(index, detail);
		if (!found || found.size > maxMemberBytes) continue;
		const member = "files/" + id + "_" + name;
		if (Buffer.byteLength(member) > 0xffff) continue;
		pending.push({ index, found, member, reference: label + member, missing });
	}
	const first = messages[0];
	const suffix = messages.length === 1 ? "" : "-" + messages[messages.length - 1].id;
	const transcript = "messages/" + format(first.time, "yyyy-MM-dd_HHmmss") + "_" + first.id + suffix + ".md";
	let reserved = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
	// Drop optional filename details before letting attachment metadata overflow the Markdown member.
	for (const [index, detail] of descriptions) {
		if (reserved <= maxMemberBytes) break;
		reserved -= Buffer.byteLength(detail);
		lines[index] = lines[index].slice(0, -detail.length);
		descriptions.delete(index);
	}
	if (reserved > maxMemberBytes) throw new TransferError("消息正文超过内网收件单项 128 MiB 限制");

	async function pack(allowCompression: boolean) {
		const entries = new Map<string, string | Uint8Array>();
		const records = lines.slice();
		let markdown = reserved;
		// The ZIP writer stores incompressible data verbatim. On overflow, budget both
		// filename copies, local/central headers and the end record without compression.
		let used = reserved + (allowCompression ? 0 : 22 + 76 + 2 * Buffer.byteLength(transcript));
		for (const { index, found, member, reference, missing } of pending) {
			if (entries.size >= 9999) break;
			const previous = Buffer.byteLength(lines[index]);
			const delta = Buffer.byteLength(reference) - previous;
			const cost = delta + (allowCompression ? 0 : 76 + 2 * Buffer.byteLength(member));
			if (markdown + delta > maxMemberBytes || used + cost + found.size > maxBatchBytes) continue;
			const bytes = await Bun.file(found.file).bytes().catch(ignoreUnavailableAttachment);
			if (!bytes) {
				const replacement = missing + (descriptions.get(index) ?? "");
				const change = Buffer.byteLength(replacement) - previous;
				records[index] = replacement;
				markdown += change;
				used += change;
				continue;
			}
			if (bytes.byteLength > maxMemberBytes || used + cost + bytes.byteLength > maxBatchBytes) continue;
			entries.set(member, bytes);
			records[index] = reference;
			markdown += delta;
			used += cost + bytes.byteLength;
		}
		entries.set(transcript, records.join("\n") + "\n");
		return encodeArchive("zip", entries);
	}

	const archive = await pack(true);
	return archive.byteLength <= maxBatchBytes ? archive : pack(false);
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

/** Let Windows check the image and execution rights without running any tool code. */
export function checkUploadTool(tool: string) {
	const kernel = dlopen("kernel32.dll", {
		CreateProcessW: {
			args: ["ptr", "ptr", "ptr", "ptr", "int", "u32", "ptr", "ptr", "ptr", "ptr"],
			returns: "int",
		},
		TerminateProcess: { args: ["u64", "u32"], returns: "int" },
		CloseHandle: { args: ["u64"], returns: "int" },
	});
	try {
		const application = Buffer.from(`${tool}\0`, "utf16le");
		const startup = Buffer.alloc(104); // STARTUPINFOW on Windows x64
		startup.writeUInt32LE(startup.length);
		const info = new BigUint64Array(3); // PROCESS_INFORMATION: two handles and two DWORD IDs
		const flags = 0x08000000 | 0x00000400 | 0x00000004; // NO_WINDOW | UNICODE_ENVIRONMENT | SUSPENDED
		const emptyEnv = Buffer.alloc(4);
		const { CreateProcessW, TerminateProcess, CloseHandle } = kernel.symbols;
		if (!CreateProcessW(ptr(application), null, null, null, 0, flags, ptr(emptyEnv), null, ptr(startup), ptr(info)))
			throw new TransferError("无法启动 GreeneTrans 上传工具，请检查安装及执行权限");
		try {
			if (!TerminateProcess(info[0], 0)) throw new TransferError("无法结束 GreeneTrans 启动检查");
		} finally {
			CloseHandle(info[1]);
			CloseHandle(info[0]);
		}
	} finally {
		kernel.close();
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
