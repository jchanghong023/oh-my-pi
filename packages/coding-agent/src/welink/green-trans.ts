import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";

const FILE = "omp_welink.zip";

export class WeLinkInboxError extends Error {
	constructor(
		readonly diagnostic: string,
		message: string,
	) {
		super(message);
	}
}

export function parseConfig(source: string) {
	const lines = source.split(/\r?\n/);
	const field = (index: number) => lines[index]?.match(/^[^:]*: ?(.*)$/)?.[1] ?? "";
	const user = Buffer.from(field(0), "base64").toString().trim();
	const password = field(1);
	const host = field(3).trim();
	if (!user || !password || !host || /[\r\n\0]/.test(user + password + host))
		throw new WeLinkInboxError("invalid-config", "Invalid ~/.getsconfig");
	return { user, password, host };
}

// GreenTrans uses implicit TLS with a self-signed certificate on the trusted intranet.
function connect(host: string, port: number, signal: AbortSignal) {
	signal.throwIfAborted();
	const socket = tls.connect({ host, port, rejectUnauthorized: false });
	const abort = () => socket.destroy();
	signal.addEventListener("abort", abort, { once: true });
	socket.once("close", () => signal.removeEventListener("abort", abort));
	socket.setTimeout(30000, () => socket.destroy(new WeLinkInboxError("timeout", "GreenTrans timeout")));
	return socket;
}

// Keep coalesced responses (notably 150 and 226) until the caller consumes them.
async function* replies(socket: tls.TLSSocket) {
	let pending = "";
	let multiline: string | undefined;
	for await (const chunk of socket) {
		pending += chunk.toString("latin1");
		let end: number;
		while ((end = pending.indexOf("\r\n")) >= 0) {
			const line = pending.slice(0, end);
			pending = pending.slice(end + 2);
			if (multiline && line !== multiline && !line.startsWith(multiline + " ")) continue;
			if (/^\d{3}-/.test(line)) {
				multiline = line.slice(0, 3);
				continue;
			}
			multiline = undefined;
			if (/^\d{3}(?: |$)/.test(line)) yield line;
		}
		if (pending.length > 65536) throw new WeLinkInboxError("invalid-reply", "Invalid GreenTrans reply");
	}
}

async function receive(socket: tls.TLSSocket) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of socket) {
		size += chunk.length;
		if (size > 256 * 1024 * 1024) throw new WeLinkInboxError("too-large", "WeLink ZIP exceeds 256 MiB");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

interface Session {
	host: string;
	control: tls.TLSSocket;
	command(request: string, ...allowed: number[]): Promise<string>;
}

type ReportStage = (stage: string) => void;

async function login(signal: AbortSignal, report: ReportStage): Promise<Session> {
	report("config");
	const { host, user, password } = parseConfig(await Bun.file(path.join(os.homedir(), ".getsconfig")).text());
	report("connect");
	const control = connect(host, 8001, signal);
	const lines = replies(control);
	async function command(request: string, ...allowed: number[]) {
		const verb = request.split(" ", 1)[0];
		if (verb) {
			report(verb);
			control.write(request + "\r\n");
		}
		const { value } = await lines.next();
		if (!value) throw new WeLinkInboxError("disconnected", "GreenTrans disconnected");
		const code = Number(value.slice(0, 3));
		if (!allowed.includes(code))
			throw new WeLinkInboxError(`FTP_${code}`, `GreenTrans ${verb || "reply"} failed (${code})`);
		return value;
	}
	try {
		await command("", 220);
		const userReply = await command("USER " + user, 331, 230);
		if (userReply.startsWith("331")) await command("PASS " + password, 230);
		for (const cmd of ["PBSZ 0", "PROT P", "TYPE I"]) await command(cmd, 200);
		return { host, control, command };
	} catch (error) {
		control.destroy();
		throw error;
	}
}

/** One collector per inbox. Its abort signal owns both the idle control socket and any active transfer. */
export function createCollector(report: ReportStage = () => {}) {
	let session: Session | undefined;
	let previousEmpty = false;
	return async (signal: AbortSignal, save: (bytes: Buffer) => void | Promise<void>) => {
		signal.throwIfAborted();
		if (!session?.control.readable || !session.control.writable) {
			session?.control.destroy();
			session = await login(signal, report);
		}
		const { host, command } = session;
		let data: tls.TLSSocket | undefined;
		try {
			const pasv = await command("PASV", 227);
			const match = pasv.match(/(?:\d+,){4}(\d+),(\d+)/);
			if (!match || +match[1] > 255 || +match[2] > 255)
				throw new WeLinkInboxError("invalid-reply", "Invalid PASV reply");
			// Ignore the advertised IP. Only the port is reachable through the intranet gateway.
			report("data-connect");
			data = connect(host, +match[1] * 256 + +match[2], signal);
			const payload = receive(data).catch((error: unknown) => ({ error }));
			const start = await command("RETR " + FILE, 125, 150, 550);
			if (start.startsWith("550")) {
				previousEmpty = false;
				return;
			}
			report("transfer");
			const [bytes] = await Promise.all([payload, command("", 226)]);
			if ("error" in bytes) throw bytes.error;
			signal.throwIfAborted();
			// A producer may still be filling the file. Confirm on the next complete transfer.
			if (!bytes.length && !previousEmpty) {
				previousEmpty = true;
				return;
			}
			previousEmpty = false;
			// Only acknowledge the remote file after durable local acceptance.
			report("persist");
			await save(bytes);
			signal.throwIfAborted();
			await command("DELE " + FILE, 250);
		} catch (error) {
			// A failed transfer can leave unread replies. Start clean on the next tick.
			previousEmpty = false;
			session.control.destroy();
			session = undefined;
			throw error;
		} finally {
			data?.destroy();
		}
	};
}
