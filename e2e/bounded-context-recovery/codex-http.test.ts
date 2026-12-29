import { type Context, test } from "../helpers/suite";
import { codex } from "./codex-fixture";
import { answer, command, content, messages, prompt, refusal, replies, result } from "./fixture";

const latest = "KEEP-CODEX-LATEST-INSTRUCTION";

export default [
	test("Codex HTTP 普通请求使用 Zstd 等级 3", async (t: Context) => {
		const { client, requests } = await codex(t, { officialHttp: true, bounded: false });
		await prompt(t, client, "ordinary", " telemetry".repeat(5000));
		await result(t, client, "ordinary");
		const frame = requests[0]!;
		t.equal(frame.encoding, "zstd");
		t.equal(frame.wireBytes, (await Bun.zstdCompress(JSON.stringify(frame.body), { level: 3 })).length);
	}),
	test("Codex HTTP 按 zstd 上传字节放行完整原文，压缩仍超限时缩减并保留最新要求", async (t: Context) => {
		const { client, requests, order } = await codex(t, {
			officialHttp: true,
			http: (_, index) => answer(`RECEIVED-${index}`, index),
		});
		const compressible = `${" telemetry".repeat(13_000)} END-OF-TELEMETRY`;
		await prompt(t, client, "fits", compressible);
		await result(t, client, "fits");
		t.equal(order, ["http"]);
		const first = requests[0]!;
		t.equal(first.encoding, "zstd");
		t.equal(first.wireBytes, (await Bun.zstdCompress(JSON.stringify(first.body), { level: 22 })).length);
		t.check(
			first.bodyBytes > 100_000 &&
				first.wireBytes! <= 100_000 &&
				JSON.stringify(first.body.input).includes(compressible),
			"原文超过十万字节但压缩后可完整送达",
			[first.bodyBytes, first.wireBytes],
		);

		// Distinct hash values keep the latest message alone above the compressed budget.
		const log = Array.from({ length: 18_000 }, (_, i) => Bun.hash(String(i)).toString(36)).join("");
		const original = `${log} ${latest}`;
		await prompt(t, client, "oversize", original);
		await result(t, client, "oversize");
		t.equal(order, ["http", "http"]);
		const second = requests[1]!;
		t.equal(second.encoding, "zstd");
		const input = JSON.stringify(second.body.input);
		t.check(
			second.wireBytes! <= 100_000 && !input.includes(log) && input.includes(latest),
			"压缩仍超限时只上传符合预算且保留最新要求的副本",
			[second.bodyBytes, second.wireBytes],
		);
		t.equal(await replies(t, client), ["RECEIVED-1", "RECEIVED-2"]);
		t.equal((await messages(t, client)).filter(message => message.role === "user").map(content), [
			compressible,
			original,
		]);
	}),
	test("Codex HTTP 未压缩时恰好十万字节完整发送，多一个 UTF-8 字节只缩减发送副本", async (t: Context) => {
		const { client, requests, order } = await codex(t, {
			http: (_, index) =>
				index === 7 ? refusal(413, "Request body too large") : answer(`DELIVERED-${index}`, index),
		});
		async function firstTurn(id: string, text: string, index: number) {
			if (index > 1) await command(t, client, { type: "new_session" });
			await prompt(t, client, id, text);
			await result(t, client, id);
			t.equal(await replies(t, client), [`DELIVERED-${index}`]);
			const frame = requests[index - 1]!;
			t.equal(frame.encoding, "identity");
			t.equal(frame.wireBytes, frame.bodyBytes);
			return frame;
		}
		// Measure first turns only: each includes fresh Codex session/turn IDs and a millisecond timestamp.
		const base = `预算：${latest}`;
		const probe = await firstTurn("measure", base, 1);
		const exact = `${".".repeat(100_000 - probe.bodyBytes)}${base}`;
		const atLimit = await firstTurn("exact", exact, 2);
		t.equal(atLimit.wireBytes, 100_000);
		t.check(JSON.stringify(atLimit.body.input).includes(exact), "等于预算时原文完整送达", atLimit.bodyBytes);

		const original = `.${exact}`;
		const above = await firstTurn("above", original, 3);
		t.equal(order, ["http", "http", "http"]);
		const input = JSON.stringify(above.body.input);
		t.check(
			above.bodyBytes <= 100_000 && !input.includes(original) && input.includes(latest),
			"多一字节的原文未上传，缩减后仍保留最新要求",
			above.bodyBytes,
		);
		t.equal((await messages(t, client)).filter(message => message.role === "user").map(content), [original]);
		await command(t, client, { type: "new_session" });
		const instruction = latest.repeat(20);
		for (const text of ["Start", "Continue", "Next", instruction]) {
			await prompt(t, client, text.slice(0, 8), text);
			await result(t, client, text.slice(0, 8));
		}
		const replay = JSON.stringify(requests[7]!.body.input);
		t.check(
			replay.includes(instruction) && !replay.includes("DELIVERED-4"),
			"先舍弃旧短回复，再裁剪最新要求",
			replay,
		);
	}),
];
