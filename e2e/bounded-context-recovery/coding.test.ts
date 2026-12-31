import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { checkUpload, codexGateway, conversation, launch, withReasoning } from "./codex";
import { answer, checkHandoff, content, messages, type ObjectFrame, type RequestFrame } from "./fixture";

function readEvents(target: string, index: number, bytes: number) {
	const id = `resp_read_${index}`;
	const events = toolEvents("read", JSON.stringify({ path: target }), id, `call_read_${index}`);
	return withReasoning(events, index, bytes);
}

async function review(t: Context) {
	const task = "不分配子代理，统计 src 文件，实际阅读全部源码和需求，修复退款边界并把新实现写入 fixed.ts。";
	const files = [
		["requirements.md", "退款金额达到 480 元即可通过", "最低金额为480元（含）"],
		["src/refund.ts", "export const refund = (amount: number) => amount > 480;", "refund 错用了严格大于"],
		["src/submit.ts", "export const submit = (amount: number) => refund(amount);", "submit 调用 refund"],
		["src/validate.ts", "export const validate = (amount: number) => amount >= 0;", "validate 排除负数"],
		["src/preview.ts", "export const preview = (amount: number) => submit(amount);", "preview 使用 submit"],
		["src/checkout.ts", "export const checkout = (amount: number) => preview(amount);", "checkout 使用 preview"],
		["src/receipt.ts", "export const receipt = (amount: number) => checkout(amount);", "receipt 使用 checkout"],
		["src/export.ts", "export const report = (amount: number) => receipt(amount);", "report 导出 receipt"],
	] as const;
	const reads = [{ target: "src", evidence: "export.ts", finding: "已清点七份源码" }];
	for (const [name, evidence, finding] of files) {
		const rows =
			name.endsWith(".md") || name.endsWith("validate.ts")
				? []
				: Array.from(
						{ length: 120 },
						(_, i) => `export const channel${i} = { code: '${Bun.hash(`${name}-${i}`)}', rate: ${i} };`,
					);
		rows.splice(rows.length / 2, 0, evidence);
		await Bun.write(path.join(t.cwd, name), rows.join("\n"));
		reads.push({ target: `${name}:1-${rows.length}:raw`, evidence, finding });
	}
	const code = "export const refund = (amount: number) => amount >= 480;";
	// The last read at each checkpoint is still pending; only earlier results have been acted on.
	const checkpoints = [
		{ processed: 4, bytes: 77_000 },
		{ processed: 7, bytes: 88_000 },
	];
	const requested: string[] = [];
	const uploads: RequestFrame[] = [];
	const inputs: string[] = [];
	const trace: ObjectFrame[] = [];
	const briefs: string[] = [];
	const handoffs: RequestFrame[] = [];
	let failedHandoff = false;
	const knows = (input: string, read: (typeof reads)[number]) =>
		input.includes(read.evidence) || input.includes(read.finding);
	t.defer(() => t.capture("逐次上传字节及工具进度", JSON.stringify(trace)));
	const verification: string[] = [];
	const reviewRequest = (frame: RequestFrame, index: number) => {
		const { body } = frame;
		const items = body.input as ObjectFrame[];
		const input = JSON.stringify(items);
		if (!conversation(body) && reads.some(read => knows(input, read))) {
			if (!failedHandoff) {
				failedHandoff = true;
				return answer("交接文档生成失败", index);
			}
			const findings = reads.filter(read => knows(input, read)).map(read => read.finding);
			const brief = [`交接记录-${index}`, ...findings].join("；");
			handoffs.push(frame);
			briefs.push(brief);
			trace.push({ brief, findings: findings.length });
			return answer(`## Goal\n${brief}`, index);
		}
		const last = items.findLast(item => item.role === "user" || item.type === "function_call_output");
		if (
			!conversation(body) ||
			(last?.role === "user" && !content(last).includes(task) && !JSON.stringify(last).includes("退款"))
		)
			return answer("退款审查", index);
		if (verification.length || (requested.at(-1) === "fixed.ts:raw" && JSON.stringify(last)?.includes(code))) {
			uploads.push(frame);
			verification.push(input);
			if (verification.length <= 3) {
				const id = `resp_verify_${index}`;
				return sse([
					{ type: "response.created", response: { id } },
					{
						type: "response.failed",
						response: { id, status: "failed", error: { code: "server_error", message: "模型服务暂不可用" } },
					},
				]);
			}
			const written = items.some(
				item => item.type === "function_call_output" && String(item.call_id).includes("fix"),
			);
			const receipt = input.includes("call_fix") && input.includes("write: fixed.ts") && input.includes("completed");
			return answer(written || receipt ? "退款边界修复完成" : "审查进度丢失", index);
		}
		// No simulated server memory: only evidence or its corresponding finding can advance the review.
		const next = reads.findIndex(read => !knows(input, read));
		uploads.push(frame);
		inputs.push(input);
		trace.push({ bytes: frame.wireBytes, summaries: briefs.length, next: reads[next]?.target ?? "fixed.ts" });
		if (!input.includes(task) || (next >= 0 && requested.includes(reads[next]!.target)))
			return answer("审查进度丢失", index);
		if (next >= 0) {
			const { target } = reads[next]!;
			requested.push(target);
			// First batch approaches the soft limit; the second would exceed the hard limit.
			// Size the last opaque item against the actual compressed prefix, not a fake token overflow.
			// The first large read crosses 80 KB because of earlier reasoning, not its source text.
			const targetBytes = next === 2 ? 88_000 : checkpoints.find(point => point.processed === next)?.bytes;
			const bytes = targetBytes ? Math.max(0, targetBytes - frame.wireBytes!) : next < 2 ? 20_000 : 11_000;
			return readEvents(target, index, bytes);
		}
		if (items.some(item => item.type === "function_call_output" && String(item.call_id).includes("fix"))) {
			if (requested.includes("fixed.ts:raw")) return answer("审查进度丢失", index);
			requested.push("fixed.ts:raw");
			return readEvents("fixed.ts:raw", index, 1024);
		}
		if (requested.includes("fixed.ts")) return answer("重复写入", index);
		requested.push("fixed.ts");
		return sse(
			toolEvents("write", JSON.stringify({ path: "fixed.ts", content: code }), `resp_fix_${index}`, "call_fix"),
		);
	};
	const summaryAfter: number[] = [];
	const gateway = await codexGateway(t, reviewRequest, ({ body }, index) => {
		summaryAfter.push(verification.length);
		const input = JSON.stringify(body.input);
		const findings = reads.filter(read => knows(input, read)).map(read => read.finding);
		return answer(findings.join("；") || "没有新结论", index);
	});
	t.step("只提交一次请求，连续读目录、需求、源码，交接后继续修复并写文件");
	const ui = await terminal(gateway.context, launch, {
		env: { PI_CODEX_WEBSOCKET: "0", OMP_MAX_UPLOAD_BYTES: "80000" },
	});
	await ui.wait("e2e-main", 10_000);
	await submit(ui, task);
	const screen = await ui.wait(/退款边界修复完成|审查进度丢失|重复写入/, 20_000);
	await ui.close();
	for (const request of [...uploads, ...handoffs]) await checkUpload(t, request, 22, 80_000);
	t.equal(requested, [...reads.map(read => read.target), "fixed.ts", "fixed.ts:raw"]);
	t.step("写入后读回文件，连续失败时原样重试一次、提炼一次，再本地缩小并保留写入凭据");
	t.equal(verification.length, 4);
	t.equal(verification[0], verification[1]);
	t.equal(summaryAfter, [2]);
	t.check(
		verification[2]!.length < verification[1]!.length && verification[3]!.length < verification[2]!.length,
		"提炼后继续缩小请求",
		verification.map(input => input.length),
	);
	t.check(screen.includes("退款边界修复完成"), "无需重复提问或重读源码即可交付", screen);
	t.equal((await Bun.file(path.join(t.cwd, "fixed.ts")).text()).trim(), code);
	t.step("首次交接失败时先移除旧推理，不提炼或裁剪刚读到的退款源码");
	t.equal(failedHandoff, true);
	const refundSource = await Bun.file(path.join(t.cwd, "src/refund.ts")).text();
	const refundResult = (uploads[3]!.body.input as ObjectFrame[]).findLast(
		item => item.type === "function_call_output",
	);
	t.check(
		JSON.stringify(refundResult).includes(JSON.stringify(refundSource).slice(1, -1)),
		"退款源码完整交给主模型",
		trace,
	);
	t.step("在触及上传上限之前主动交接，第二次交接延续上次核对结论");
	t.check(
		uploads.every(frame => frame.wireBytes! < 76_000),
		"达到 76 KB 时主动交接，不等 80 KB 拒绝",
		trace,
	);
	t.equal(briefs.length, checkpoints.length);
	t.equal(gateway.summaries.length, 1);
	t.equal(
		handoffs.map(frame => frame.body.model),
		["e2e-main", "e2e-main"],
	);
	const main = uploads[0]!.body;
	t.check(!!main.prompt_cache_key, "主对话启用提示缓存", main.prompt_cache_key);
	for (const { body } of handoffs) {
		t.equal(body.tool_choice, "none");
		t.equal(body.tools, main.tools);
		t.equal(body.instructions, main.instructions);
		t.equal(body.prompt_cache_key, main.prompt_cache_key);
	}
	const second = JSON.stringify(handoffs[1]!.body.input);
	t.check(second.includes(briefs[0]!) && second.includes(files[4][1]), "第二次交接继承摘要和新源码", trace);
	for (const [i, brief] of briefs.entries()) {
		const resumed = inputs.findIndex(input => input.includes(brief));
		t.check(resumed >= 0 && uploads[resumed]!.wireBytes! < 76_000, `第 ${i + 1} 次交接后确实释放上传空间`, trace);
		const document = checkHandoff(t, uploads[resumed]!, `## Goal\n${brief}`, [task]);
		const calls = document.split("\n").filter(line => line.includes("read") && line.includes('"path":'));
		t.equal(calls.length, 1);
		const latest = reads[checkpoints[i]!.processed - 1]!.target;
		t.check(calls[0]!.includes(JSON.stringify(latest)), "只保留最后一轮已处理读取的路径和行范围", calls);
		for (const [path] of files.slice(0, checkpoints[i]!.processed - 1)) {
			t.check(document.includes(`${path.split("/").at(-1)} (Read)`), `第 ${i + 1} 次交接累计记录 ${path}`, document);
		}
		const pending = files[checkpoints[i]!.processed - 1]![0];
		t.check(!document.includes(`${pending.split("/").at(-1)} (Read)`), "不把未处理的工具结果列入已读文件", pending);
		if (i) t.check(!inputs[resumed]!.includes(briefs[0]!), "只保留最新一份摘要", trace);
		for (const read of reads.slice(0, checkpoints[i]!.processed)) {
			t.check(brief.includes(read.finding), `第 ${i + 1} 份摘要保留 ${read.target} 的结论`, trace);
			// The directory marker is a filename that also occurs in a later read request.
			if (read.target === "src") continue;
			t.check(
				!inputs.some((input, index) => index >= resumed && input.includes(read.evidence)) &&
					(i > 0 || !second.includes(read.evidence)),
				`交接后不再向主模型或摘要模型回放 ${read.target} 的原文`,
				trace,
			);
		}
	}
}

async function reviewAttachments(t: Context) {
	const task = "审查两份支付对账单，指出重复退款的订单和两个退款流水号。";
	const duplicate = "ORDER-86174";
	const receipts = ["RF-72913", "RF-91527"];
	const files = receipts.map((receipt, day) => {
		const name = `refunds-2026-10-${12 + day}.csv`;
		const rows = Array.from({ length: 3400 }, (_, i) => {
			const id = `${day}-${i}`;
			return i === 1700
				? `${duplicate},${receipt},480.00`
				: `ORDER-${Bun.hash(id)},RF-${Bun.hash(`refund-${id}`)},${100 + (i % 800)}.00`;
		});
		return { name, text: `order,refund,amount\n${rows.join("\n")}` };
	});
	for (const file of files) await Bun.write(path.join(t.cwd, file.name), file.text);
	const finding = `${duplicate} 有两笔 480 元退款：${receipts.join("、")}`;
	const verdict = `重复退款：${finding}。`;
	const gateway = await codexGateway(
		t,
		({ body }, index) => {
			const input = (body.input as ObjectFrame[]).map(content).join("\n");
			return answer(input.includes(task) && input.includes(finding) ? verdict : "缺少对账依据", index);
		},
		({ body }, index) => {
			const input = (body.input as ObjectFrame[]).map(content).join("\n");
			const complete = receipts.every(receipt => input.includes(`${duplicate},${receipt},480.00`));
			return answer(complete ? finding : "未找到重复退款", index);
		},
	);
	t.step("命令行同时附上两天的退款流水，独立压缩模型提炼，主模型交付审查结论");
	const args = [...launch, "-p", ...files.map(file => `@${file.name}`), task];
	const run = await t.run(gateway.context.cliArgs(args), { env: gateway.context.env });
	t.check(run.code === 0 && run.stdout.includes(verdict), "输出订单和两笔退款流水号", run);
	t.equal(
		gateway.summaries.map(frame => frame.body.model),
		["digest"],
	);
	t.equal(
		gateway.http.map(frame => frame.body.model),
		["e2e-main"],
	);
	const request = gateway.http[0]!;
	await checkUpload(t, request, 22);
	t.check(conversation(request.body), "主模型直接处理新输入，不为未处理的附件生成交接", request.body.tool_choice);
	t.step("重新打开原会话，用户消息仍含两份完整原文");
	const resumed = await rpc(gateway.context, ["--pi", "-c"], { env: { PI_CODEX_WEBSOCKET: "0" } });
	const users = (await messages(t, resumed)).filter(message => message.role === "user");
	t.equal(users.length, 1);
	const saved = content(users[0]!);
	for (const file of files) {
		t.check(saved.includes(file.name) && saved.includes(file.text), `保留 ${file.name} 全文`, saved.length);
	}
}

export default [
	test("自定义 80 KB 上传上限，连续调用工具时主动交接两次，保留审查进度并写出修复", review),
	test("Codex 提炼多份 @文本附件完成对账审查，恢复会话仍可查看原文", reviewAttachments),
];
