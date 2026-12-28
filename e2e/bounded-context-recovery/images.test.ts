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
	test("图片超过单图旧阈值仍原样发送；正文合计超限只缩小发送副本", async (t: Context) => {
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
		await command(t, client, { type: "prompt", id: "fits", message: "IMAGE-WITH-ROOM", images });
		await result(t, client, "fits");
		t.check(data.length > 50_000, "测试图片超过旧单图请求阈值", data.length);
		t.check(
			requestImage(remote.requests[0]?.body.input) === original,
			"总预算足够时大图不缩减",
			remote.requests[0]?.bodyBytes,
		);
		await command(t, client, { type: "new_session" });
		const message = `${".".repeat(54_000)} KEEP-WHOLE-INSTRUCTION`;
		await command(t, client, { type: "prompt", id: "shrink", message, images });
		await result(t, client, "shrink");
		t.equal(remote.requests.length, 2);
		const frame = remote.requests[1]!;
		const image = requestImage(frame.body.input);
		t.check(
			typeof image === "string" &&
				image.startsWith("data:image/") &&
				image.length < original.length &&
				frame.wireBytes! <= 100_000,
			"请求保留缩小后的图片且真实发送正文不超限",
			{ imageLength: typeof image === "string" ? image.length : null, bytes: frame.wireBytes },
		);
		t.check(JSON.stringify(frame.body.input).includes(message), "缩图足够时不裁剪用户文字", frame.bodyBytes);
		const saved = (await messages(t, client)).find(msg => msg.role === "user")?.content as ObjectFrame[];
		t.check(
			saved.some(block => block.type === "image" && block.data === data),
			"原始图片仍在本地聊天记录",
			saved.map(block => block.type),
		);
		t.equal(await replies(t, client), ["MODEL-OK"]);
	}),
];
