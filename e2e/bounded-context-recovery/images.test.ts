import { deflateSync } from "node:zlib";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { command, configure, lean, messages, provider, replies, result, startup, type ObjectFrame } from "./fixture";

function fixtureImage() {
	const side = 128;
	const rows = Buffer.alloc(side * (side * 3 + 1));
	let state = 0x7d9513f1;
	for (let offset = 0; offset < rows.length; ++offset) {
		if (offset % (side * 3 + 1) === 0) continue;
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		rows[offset] = state & 255;
	}
	function chunk(name: string, payload: Uint8Array) {
		const buffer = Buffer.alloc(12 + payload.length);
		buffer.writeUInt32BE(payload.length);
		buffer.write(name, 4);
		buffer.set(payload, 8);
		buffer.writeUInt32BE(Bun.hash.crc32(buffer.subarray(4, -4)), buffer.length - 4);
		return buffer;
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(side, 0);
	header.writeUInt32BE(side, 4);
	header.set([8, 2], 8);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", new Uint8Array()),
	]);
}

export default [
	test("指定窗口发送图片，模型收到原图且聊天记录保留图片", async (t: Context) => {
		const remote = provider(t);
		await configure(t, remote.url, { images: { noAutoResize: true } });
		const client = await rpc(t, [
			"--model",
			"openai/e2e-vision",
			...startup.slice(2),
			...lean,
			"--max-context",
			"200k",
			"--no-session",
		]);
		const data = fixtureImage().toString("base64");
		const images = [{ type: "image", mimeType: "image/png", data }];
		const original = `data:image/png;base64,${data}`;
		const requestImage = (input: unknown) =>
			(input as { content?: ObjectFrame[] }[])
				.flatMap(item => (Array.isArray(item.content) ? item.content : []))
				.find(block => block.type === "input_image")?.image_url;
		await command(t, client, { type: "prompt", id: "fits", message: "请描述这张图片中的纹理。", images });
		await result(t, client, "fits");
		t.check(
			requestImage(remote.requests[0]?.body.input) === original,
			"总预算足够时大图不缩减",
			remote.requests[0]?.bodyBytes,
		);
		const saved = (await messages(t, client)).find(msg => msg.role === "user")?.content as ObjectFrame[];
		t.check(
			saved.some(block => block.type === "image" && block.data === data),
			"原始图片仍在本地聊天记录",
			saved.map(block => block.type),
		);
		t.equal(await replies(t, client), ["MODEL-OK"]);
	}),
];
