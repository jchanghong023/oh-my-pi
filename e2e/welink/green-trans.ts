import { createServer as createTcpServer, type Server, type Socket } from "node:net";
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

export type Transfer = { bytes: Buffer; endCode?: 426; hold?: "data" | "completion"; chunkIntervalMs?: number };
type Passive = { server: Server; socket?: Promise<tls.TLSSocket> };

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
	let listings = 0;
	let activeControls = 0;
	let activeData = 0;
	const mock = {
		files,
		requests,
		errors,
		get connections() {
			return connections;
		},
		get listings() {
			return listings;
		},
		get activeControls() {
			return activeControls;
		},
		get activeData() {
			return activeData;
		},
		loginFailures: 0,
		stallNextPassiveHandshake: false,
		stalledHandshakeAt: 0,
		stalledHandshakeClosed: false,
		list: (): Transfer => ({
			bytes: Buffer.from([...files].map(([name, bytes]) => entry(name, bytes.length)).join("\r\n")),
		}),
		retrieve: (name: string): Transfer | undefined => {
			const bytes = files.get(name);
			return bytes && { bytes };
		},
		delete: (name: string): 250 | 450 => (files.delete(name) ? 250 : 450),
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
		let timer: NodeJS.Timeout | undefined;
		function closePassive() {
			if (passive?.server.listening) passive.server.close();
			clearInterval(timer);
		}
		socket.once("close", () => {
			--activeControls;
			closePassive();
		});
		const reply = (code: number, text = "fixture") => socket.write(`${code} ${text}\r\n`);
		async function transfer(result: Transfer | undefined) {
			if (!passive) throw new Error("Transfer without PASV");
			if (!passive.socket) {
				// The control channel is healthy; only the passive data TLS handshake stalls.
				reply(150);
				return;
			}
			const data = await passive.socket;
			if (!result) {
				reply(550);
				data.end();
				return;
			}
			reply(150);
			if (result.hold === "data") return;
			const end = () =>
				data.end(() => {
					if (result.hold !== "completion") reply(result.endCode ?? 226);
				});
			if (result.chunkIntervalMs === undefined) {
				data.write(result.bytes);
				end();
				return;
			}
			let index = 0;
			const sendChunk = () => {
				if (index === 6) {
					closePassive();
					end();
					return;
				}
				const length = result.bytes.length;
				data.write(result.bytes.subarray(Math.floor((index * length) / 6), Math.floor((++index * length) / 6)));
			};
			sendChunk();
			const interval = setInterval(sendChunk, result.chunkIntervalMs);
			timer = interval;
			data.once("close", () => clearInterval(interval));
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
					if (arg !== FTP_PASSWORD || mock.loginFailures > 0) {
						if (mock.loginFailures > 0) --mock.loginFailures;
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
					const stallHandshake = mock.stallNextPassiveHandshake;
					mock.stallNextPassiveHandshake = false;
					const accepted = stallHandshake ? undefined : Promise.withResolvers<tls.TLSSocket>();
					const server = accepted
						? tls.createServer({ cert, key }, data => {
								data.on("error", () => {});
								++activeData;
								data.once("close", () => --activeData);
								accepted.resolve(data);
								server.close();
							})
						: createTcpServer(data => {
								data.once("data", bytes => {
									if (bytes[0] === 0x16) mock.stalledHandshakeAt = performance.now();
									else errors.push("Expected a TLS handshake record on passive TCP");
								});
								data.once("close", () => {
									mock.stalledHandshakeClosed = true;
								});
								server.close();
							});
					server.on("connection", track);
					passiveServers.add(server);
					server.once("close", () => passiveServers.delete(server));
					passive = { server, socket: accepted?.promise };
					const port = await listen(server, 0);
					if (socket.destroyed) {
						server.close();
						break;
					}
					reply(227, `Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
					break;
				}
				case "MLSD":
					++listings;
					await transfer(mock.list());
					break;
				case "RETR":
					await transfer(mock.retrieve(arg));
					break;
				case "DELE":
					reply(mock.delete(arg));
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
