import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { runSessionSdk } from "./session-sdk";

function resp(command: Buffer): { args: string[]; end: number } | undefined {
	const head = command.indexOf("\r\n");
	if (head < 0) return;
	if (command[0] !== 42) throw new Error("Expected a Redis command array");
	const count = Number(command.toString("utf8", 1, head));
	const args = [];
	let end = head + 2;
	for (let index = 0; index < count; index++) {
		const digits = command.indexOf("\r\n", end);
		if (digits < 0) return;
		if (command[end] !== 36) throw new Error("Expected a Redis bulk argument");
		const length = Number(command.toString("utf8", end + 1, digits));
		end = digits + 2 + length + 2;
		if (command.length < end) return;
		args.push(command.toString("utf8", digits + 2, end - 2));
	}
	return { args, end };
}

function bulk(text: string | null): string {
	return text === null ? "$-1\r\n" : `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
}

export default [
	test("Redis 会话删除在 Windows 清除该会话的文件键和元数据，保持相邻会话原样", async (t: Context) => {
		const transcript = path.join(t.cwd, "drop.jsonl");
		const artifact = path.join(t.cwd, "drop", "nested", "note.txt");
		const neighbor = path.join(t.cwd, "drop-next.jsonl");
		const other = path.join(t.cwd, "drop-next", "note.txt");
		const prefix = "test-sessions:";
		const files = new Map([
			[`${prefix}file:${transcript}`, "delete owner transcript"],
			[`${prefix}file:${artifact}`, "delete owner attachment"],
			[`${prefix}file:${neighbor}`, "keep neighbor transcript"],
			[`${prefix}file:${other}`, "keep neighbor attachment"],
		]);
		const fields = [transcript, artifact, neighbor, other].map(file => [file, "1"] as const);
		const hashes = new Map([
			[`${prefix}meta`, new Map(fields)],
			[`${prefix}title`, new Map(fields)],
		]);
		const unexpected: string[] = [];
		const listener = Bun.listen<Buffer>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					socket.data = Buffer.alloc(0);
				},
				data(socket, bytes) {
					let remaining = Buffer.concat([socket.data, bytes]);
					while (true) {
						const frame = resp(remaining);
						if (!frame) break;
						const [command, key = "", ...rest] = frame.args;
						const hash = hashes.get(key);
						const array = (values: string[]) => `*${values.length}\r\n${values.map(bulk).join("")}`;
						switch (command?.toUpperCase()) {
							case "HELLO":
								socket.write(
									`%3\r\n${bulk("server")}${bulk("redis")}${bulk("version")}${bulk("7.0.0")}${bulk("proto")}:3\r\n`,
								);
								break;
							case "CLIENT":
								socket.write("+OK\r\n");
								break;
							case "PING":
								socket.write("+PONG\r\n");
								break;
							case "HGETALL":
								socket.write(`%${hash?.size ?? 0}\r\n${hash ? [...hash].flat().map(bulk).join("") : ""}`);
								break;
							case "SCAN":
								socket.write(`*2\r\n${bulk("0")}${array([...files.keys()])}`);
								break;
							case "STRLEN":
								socket.write(`:${Buffer.byteLength(files.get(key) ?? "")}\r\n`);
								break;
							case "GET":
								socket.write(bulk(files.get(key) ?? null));
								break;
							case "DEL":
								socket.write(`:${[key, ...rest].filter(file => files.delete(file)).length}\r\n`);
								break;
							case "HDEL":
								socket.write(`:${rest.filter(field => hash?.delete(field)).length}\r\n`);
								break;
							default:
								unexpected.push(command ?? "");
								socket.write(`-ERR unexpected command for isolated Redis fixture: ${command}\r\n`);
						}
						remaining = remaining.subarray(frame.end);
					}
					socket.data = remaining;
				},
			},
		});
		t.defer(() => listener.stop(true));
		const entry = new URL("../../packages/coding-agent/src/index.ts", import.meta.url).href;
		const stdout = await runSessionSdk(
			t,
			`
			import { RedisSessionStorage } from ${JSON.stringify(entry)};
			const client = new Bun.RedisClient(${JSON.stringify(`redis://127.0.0.1:${listener.port}`)}, { autoReconnect: false });
			try {
				const store = await RedisSessionStorage.create({ client, prefix: ${JSON.stringify(prefix)} });
				const session = SessionManager.create(process.cwd(), process.cwd(), store);
				try {
					await session.dropSession(${JSON.stringify(transcript)});
					console.log(JSON.stringify(${JSON.stringify([transcript, artifact, neighbor, other])}.map(file => store.existsSync(file))));
				} finally { await session.close(); }
			} finally { client.close(); }
		`,
		);
		t.equal(unexpected, []);
		t.equal(JSON.parse(stdout), [false, false, true, true]);
		t.equal(
			[...files],
			[
				[`${prefix}file:${neighbor}`, "keep neighbor transcript"],
				[`${prefix}file:${other}`, "keep neighbor attachment"],
			],
		);
		for (const hash of hashes.values()) t.equal([...hash.keys()], [neighbor, other]);
	}),
];
