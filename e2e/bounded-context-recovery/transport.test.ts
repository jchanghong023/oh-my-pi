import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { checkUpload, codexGateway, conversation, launch } from "./codex";
import { answer, content, type ObjectFrame, prompt, replies, type RequestFrame, result } from "./fixture";

async function pasteReport(t: Context) {
	const marker = "FAILED order R-731";
	const rows = Array.from({ length: 1100 }, (_, i) =>
		`2026-10-12 10:30:00 checkout ${i === 550 ? marker : `OK order R-${i}`} payment status checked`.padEnd(99, "."),
	);
	const report = `${rows.join("\n")}\n`;
	const question = "找出支付记录中失败的订单号";
	const followup = "请再报一次订单号。";
	const turns: RequestFrame[] = [];
	const gateway = await codexGateway(t, (frame, index) => {
		const { body } = frame;
		const input = body.input as ObjectFrame[];
		const last = content(input.findLast(item => item.role === "user") ?? {});
		if (!conversation(body) || (!last.includes(question) && !last.includes(followup)))
			return answer("支付记录", index);
		turns.push(frame);
		if (!input.some(item => content(item).includes(report.trimEnd()))) return answer("缺少原文", index);
		return answer(last.includes(followup) ? "复核完成 R-731" : "原文核对成功 R-731", index);
	});
	const ui = await terminal(gateway.context, launch, { env: { PI_CODEX_WEBSOCKET: "0" } });
	await ui.wait("e2e-main", 10_000);
	await ui.type(question);
	await ui.paste(report);
	await ui.wait("Attach as a wrapped block");
	await ui.keys("enter");
	await ui.keys("enter");
	await ui.wait("原文核对成功 R-731", 10_000);
	await submit(ui, followup);
	await ui.wait("复核完成 R-731");
	await ui.close();
	t.equal(turns.length, 2);
	for (const turn of turns) {
		await checkUpload(t, turn, 22);
		t.check(
			turn.bodyBytes > 110_000 && turn.wireBytes! < 95_000,
			"原始日志超过上限但无损压缩后可直接上传",
			turn.wireBytes,
		);
	}
	t.equal(gateway.summaries.length, 0);
}

export default [
	test(
		"probe-upload 逐次报告三次实际上传大小，并给出最大成功值",
		async (t: Context) => {
			const gateway = await codexGateway(t, (_, index) => answer("OK", index));
			const run = await t.run(gateway.context.cliArgs(["probe-upload", "--count", "3"]), {
				env: { ...gateway.context.env, OMP_MAX_UPLOAD_BYTES: "80000" },
			});
			t.check(run.code === 0, "完成三次上传探测", run);
			t.equal(
				gateway.http.map(frame => frame.wireBytes),
				[80_000, 85_000, 90_000],
			);
			for (const { body } of gateway.http) {
				t.equal(body.model, "gpt-6-luna");
				t.equal((body.reasoning as ObjectFrame).effort, "medium");
			}
			t.equal(gateway.socket.upgrades.length, 0);
			t.equal(run.stdout.match(/\d+ 字节 · 成功/g), ["80000 字节 · 成功", "85000 字节 · 成功", "90000 字节 · 成功"]);
			t.check(run.stdout.includes("OMP_MAX_UPLOAD_BYTES=90000"), "给出最大成功上传值", run.stdout);
		},
		{ timeoutMs: 10_000 },
	),
	test("普通 --pi 仍可使用 WebSocket，关闭时 HTTP 保持 Zstd 3", async (t: Context) => {
		const gateway = await codexGateway(t, (_, index) => answer("HTTP-REPLY", index));
		const ws = await rpc(gateway.context, ["--pi"], { env: { PI_CODEX_WEBSOCKET: "1" } });
		await prompt(t, ws, "hello", "请介绍一下这个项目。");
		await result(t, ws, "hello");
		await prompt(t, ws, "more", "还需要哪些依赖？");
		await result(t, ws, "more");
		t.equal(await replies(t, ws), ["WS-REPLY", "WS-REPLY"]);
		t.equal(gateway.socket.requests.at(-1)?.body.previous_response_id, "resp_ws_1");
		t.equal(gateway.http.length, 0);
		await ws.close();
		const plain = await rpc(gateway.context, ["--pi"], { env: { PI_CODEX_WEBSOCKET: "0" } });
		await prompt(t, plain, "http", "请列出启动步骤。");
		await result(t, plain, "http");
		t.equal(await replies(t, plain), ["HTTP-REPLY"]);
		t.equal(gateway.http.length, 1);
		await checkUpload(t, gateway.http[0]!, 3);
		t.equal(gateway.summaries.length, 0);
	}),
	test("启用 WebSocket 时受限会话从首轮起只走 HTTP，三轮累计超过 100 KB 不交接", async (t: Context) => {
		const gateway = await codexGateway(t, ({ body }, index) => {
			const text = JSON.stringify(body.input);
			return answer(text.includes("SAMPLE-731") ? `核对完成 ${index}` : "缺少记录", index);
		});
		const client = await rpc(gateway.context, launch, { env: { PI_CODEX_WEBSOCKET: "1" } });
		const ledger = Array.from({ length: 2700 }, (_, i) => `${i}: ${Bun.hash(`order-${i}`)}`).join("\n");
		const questions = [`核对 SAMPLE-731 支付记录\n${ledger}`, "总结支付记录。", "继续核对。"];
		for (const [i, message] of questions.entries()) {
			await prompt(t, client, `order-${i}`, message);
			await result(t, client, `order-${i}`);
		}
		const answers = await replies(t, client);
		await client.close();
		t.equal(gateway.socket.upgrades.length, 0);
		t.equal(gateway.http.length, questions.length);
		t.equal(answers, ["核对完成 1", "核对完成 2", "核对完成 3"]);
		const history: { role: string; text: string }[] = [];
		for (const [i, frame] of gateway.http.entries()) {
			await checkUpload(t, frame, 22);
			t.check(frame.wireBytes! < 95_000, "单次未到交接点", frame.wireBytes);
			history.push({ role: "user", text: questions[i]! });
			const input = frame.body.input as ObjectFrame[];
			let previous = -1;
			for (const { role, text } of history) {
				const position = input.findIndex(item => item.role === role && content(item).includes(text));
				t.check(position > previous, `第 ${i + 1} 轮依次收到完整账本、历次问答和本轮问题`, {
					role,
					text: text.slice(0, 40),
					position,
					previous,
				});
				previous = position;
			}
			history.push({ role: "assistant", text: answers[i]! });
		}
		const sizes = gateway.http.map(frame => frame.wireBytes!);
		t.check(sizes.reduce((sum, n) => sum + n, 0) > 100_000, "三次实际上传合计超过 100 KB", sizes);
		t.equal(gateway.summaries.length, 0);
	}),
	test("Codex 输入框粘贴 110 KB 日志，HTTP 无损上传并保留原文追问", pasteReport),
];
