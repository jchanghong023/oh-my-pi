import type { Server, Socket } from "node:net";
import * as tls from "node:tls";
import type { Context } from "../helpers/suite";

// Public loopback-only fixture from the repository's TLS transport tests; not a service credential.
const cert = `-----BEGIN CERTIFICATE-----
MIIBeDCCAR6gAwIBAgIUUwabqd3Od7EpG/ATV629mXWtBsQwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTEwOTE1NTk1NFoXDTM2MTEwNjE1
NTk1NFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEjvF5z4aomNL5GdUqnM1yLEgQiM8Sb/rJibj0fLBNbmM5oDcTdGJUntrZ
v9WW+eG3c+/Lq/igRBtMkdavU/07mqNOMEwwHQYDVR0OBBYEFHDpHVV9wIE8Gl5X
+mockv/85YhmMA8GA1UdEwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0
hwR/AAABMAoGCCqGSM49BAMCA0gAMEUCIQCmy4ctVfbwjBvnX4Gugym8ufhGvFcs
3sWcUOIn65HLZwIgVJ2ME54BhenZsJFj3IrVgK0VIzlc56Vu4sMYxrf5Mak=
-----END CERTIFICATE-----`;
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgoH/zLt4tzIx+JpyO
SjEUvLUB4G73eBx89eXc4f103WmhRANCAASO8XnPhqiY0vkZ1SqczXIsSBCIzxJv
+smJuPR8sE1uYzmgNxN0YlSe2tm/1Zb54bdz78ur+KBEG0yR1q9T/Tua
-----END PRIVATE KEY-----`;

export const LOOPBACK = "127.0.0.1";
export const FTP_USER = "welink-e2e-user";
export const FTP_PASSWORD = "welink-e2e:password";

type Passive = { server: Server; socket: Promise<tls.TLSSocket> };

function listen(server: Server, port: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	server.once("error", reject);
	server.listen({ host: LOOPBACK, port, exclusive: true }, () => {
		server.off("error", reject);
		const address = server.address();
		if (!address || typeof address === "string") return reject(new Error("Expected an IPv4 endpoint"));
		resolve(address.port);
	});
	return promise;
}

export function entry(name: string, size: number): string {
	return `Type=file;Size=${size}; ${name}`;
}

export function batch(first: string, last = first): string {
	return `omp_welink_1798416000000_${first}_${last}.zip`;
}

export async function greenTrans(t: Context) {
	const files = new Map<string, Buffer>();
	const requests: { connection: number; command: string }[] = [];
	const sockets = new Set<Socket>();
	const passiveServers = new Set<Server>();
	const errors: string[] = [];
	let connections = 0;
	let activeControls = 0;
	const mock = {
		files,
		requests,
		errors,
		get connections() {
			return connections;
		},
		get activeControls() {
			return activeControls;
		},
	};

	function track(socket: Socket) {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
	}

	const control = tls.createServer({ cert, key }, socket => {
		socket.on("error", () => {});
		const connection = ++connections;
		++activeControls;
		let passive: Passive | undefined;
		function closePassive() {
			if (passive?.server.listening) passive.server.close();
		}
		socket.once("close", () => {
			--activeControls;
			closePassive();
		});
		const reply = (code: number, text = "fixture") => socket.write(`${code} ${text}\r\n`);
		async function transfer(result: Buffer | undefined) {
			if (!passive) throw new Error("Transfer without PASV");
			const data = await passive.socket;
			if (!result) {
				reply(550);
				data.end();
				return;
			}
			reply(150);
			data.write(result);
			data.end(() => {
				reply(226);
			});
		}
		async function handle(line: string) {
			const split = line.indexOf(" ");
			const verb = split < 0 ? line : line.slice(0, split);
			const arg = split < 0 ? "" : line.slice(split + 1);
			requests.push({ connection, command: verb === "PASS" ? verb : line });
			switch (verb) {
				case "USER":
					reply(arg === FTP_USER ? 331 : 530);
					break;
				case "PASS":
					if (arg !== FTP_PASSWORD) {
						reply(530);
						socket.end();
					} else reply(230);
					break;
				case "PBSZ":
					reply(arg === "0" ? 200 : 501);
					break;
				case "PROT":
					reply(arg === "P" ? 200 : 501);
					break;
				case "TYPE":
					reply(arg === "I" ? 200 : 501);
					break;
				case "PASV": {
					closePassive();
					const accepted = Promise.withResolvers<tls.TLSSocket>();
					const server = tls.createServer({ cert, key }, data => {
						data.on("error", () => {});
						accepted.resolve(data);
						server.close();
					});
					server.on("connection", track);
					passiveServers.add(server);
					server.once("close", () => passiveServers.delete(server));
					passive = { server, socket: accepted.promise };
					const port = await listen(server, 0);
					if (socket.destroyed) {
						server.close();
						break;
					}
					reply(227, `Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
					break;
				}
				case "MLSD":
					await transfer(Buffer.from([...files].map(([name, bytes]) => entry(name, bytes.length)).join("\r\n")));
					break;
				case "RETR":
					await transfer(files.get(arg));
					break;
				case "DELE":
					reply(files.delete(arg) ? 250 : 450);
					break;
				default:
					errors.push(`Unexpected command: ${verb}`);
					reply(502);
			}
		}
		let partial = "";
		let pending = Promise.resolve();
		socket.setEncoding("latin1");
		socket.on("data", (chunk: string) => {
			partial += chunk;
			let i: number;
			while ((i = partial.indexOf("\r\n")) >= 0) {
				const line = partial.slice(0, i);
				partial = partial.slice(i + 2);
				pending = pending
					.then(() => handle(line))
					.catch(error => {
						errors.push(String(error));
						socket.destroy();
					});
			}
		});
		reply(220);
	});
	control.on("connection", track);
	t.defer(async () => {
		t.capture("FTPS commands", JSON.stringify(requests));
		for (const socket of sockets) socket.destroy();
		for (const server of passiveServers) if (server.listening) server.close();
		if (control.listening) {
			const closed = Promise.withResolvers<void>();
			control.close(() => closed.resolve());
			await closed.promise;
		}
	});
	// GreenTrans has a fixed control port. Never use a machine-wide redirect or
	// proceed against an existing listener if this test cannot own it.
	try {
		await listen(control, 8001);
	} catch (error) {
		t.block(`无法独占 GreenTrans 模拟端口 ${LOOPBACK}:8001：${String(error)}`);
	}
	return mock;
}
