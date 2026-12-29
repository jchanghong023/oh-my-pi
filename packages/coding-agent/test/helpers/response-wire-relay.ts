import * as net from "node:net";

// Bun delivers inflated messages. Observe the masked frames before Bun decodes them,
// counting only data payloads, including continuations but not interleaved control frames.
class WireSizes {
	readonly messages: number[] = [];
	#header = Buffer.alloc(10);
	#used = 0;
	#skip = 0;
	#size = 0;

	consume(data: Buffer) {
		let offset = 0;
		while (offset < data.length) {
			if (this.#skip) {
				const n = Math.min(this.#skip, data.length - offset);
				this.#skip -= n;
				offset += n;
				continue;
			}
			this.#header[this.#used++] = data[offset++];
			if (this.#used < 2) continue;
			const length = this.#header[1] & 127;
			const bytes = length === 127 ? 10 : length === 126 ? 4 : 2;
			if (this.#used < bytes) continue;
			this.#used = 0;
			const size =
				bytes === 10
					? Number(this.#header.readBigUInt64BE(2))
					: bytes === 4
						? this.#header.readUInt16BE(2)
						: length;
			this.#skip = size + (this.#header[1] & 128 ? 4 : 0);
			if (this.#header[0] & 8) continue;
			this.#size += size;
			if (this.#header[0] & 128) {
				this.messages.push(this.#size);
				this.#size = 0;
			}
		}
	}
}

interface Connection {
	sizes?: WireSizes;
	abort: AbortController;
}

// Let Bun own HTTP, upgrades and permessage-deflate. Tap only bytes arriving after upgrade.
export function createWireRelay(targetPort: number) {
	const connections = new Map<number, Connection>();
	const relay = net.createServer(client => {
		const peer = net.connect(targetPort, "127.0.0.1");
		const connection: Connection = { abort: new AbortController() };
		let port: number | undefined;
		peer.once("connect", () => {
			port = peer.localPort!;
			connections.set(port, connection);
			client.on("data", (data: Buffer) => connection.sizes?.consume(data));
			client.pipe(peer).pipe(client);
		});
		const close = () => {
			if (port !== undefined && connections.get(port) === connection) connections.delete(port);
			connection.abort.abort();
			client.destroy();
			peer.destroy();
		};
		client.on("error", close).on("close", close);
		peer.on("error", close).on("close", close);
	});
	function upgrade(peerPort: number | undefined) {
		const connection = peerPort === undefined ? undefined : connections.get(peerPort);
		if (!connection) return;
		const sizes = new WireSizes();
		connection.sizes = sizes;
		return { sizes, abort: connection.abort };
	}
	return { relay, upgrade };
}
