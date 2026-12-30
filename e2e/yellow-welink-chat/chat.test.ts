import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, fileList, yellowGroup } from "../yellow-welink/client";
import { enter, model, setTakeover, textOf } from "./model";

function pdf(text: string) {
	const stream = `BT /F1 18 Tf 50 700 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
	];
	let doc = "%PDF-1.4\n";
	const offsets = objects.map((object, i) => {
		const offset = doc.length;
		doc += `${i + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	return (
		doc +
		`xref\n0 6\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}` +
		`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${doc.length}\n%%EOF\n`
	);
}

const attached = { exclusive: true, timeoutMs: 65_000 };
export default [
	test(
		"仅接收时合并群内图文和 PDF，本机接管后回群并继续处理补充，关闭后恢复本地输入",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			await fs.writeFile(c.reply, "");
			c.rows(c.yellow(100, "历史目标群不得执行"));
			const cached = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cached);
			const pic = path.join(cached, "fixture.png");
			const document = path.join(cached, "fixture.pdf");
			const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAe2Q70AAAAAASUVORK5CYII=";
			await fs.writeFile(pic, Buffer.from(image, "base64"));
			await fs.writeFile(document, pdf("PDF_E2E_EXTRACTED_TEXT"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`);
			await enter(ui, "/welink");
			await ui.wait("WeLink 仅接收");
			m.plans.push({ text: "一条输入合并完成" });
			c.rows(
				c.yellow(101, "请分析这张图"),
				c.yellow(102, "【OMP】已收到"),
				c.yellow(103, "这是本周销售额", fileList("fixture.png", pic)),
				c.yellow(104, "还有本周销售报告", fileList("fixture.pdf", document)),
				c.red(105, "明天开会"),
			);
			await ui.wait("一条输入合并完成");
			const received = m.requests[0].messages.filter(msg => msg.role === "user");
			t.equal(received.length, 1);
			const combined = textOf(received[0]);
			t.check(
				combined.includes("请分析这张图") &&
					combined.indexOf("这是本周销售额") > combined.indexOf("请分析这张图") &&
					!combined.includes("明天开会") &&
					!combined.includes("已收到") &&
					!combined.includes("历史"),
				"同一输入保持手机和电脑顺序，不重复历史、不接受其他群或回显",
				received,
			);
			t.equal(combined.match(/请分析这张图/g)?.length, 1);
			t.check(
				Array.isArray(received[0].content) &&
					received[0].content.some(
						part =>
							part.type === "image_url" &&
							typeof part.image_url.url === "string" &&
							/^data:image\/(?:png|webp);base64,.+/.test(part.image_url.url),
					),
				"图片在同一模型请求中",
				received,
			);
			t.check(
				combined.includes("还有本周销售报告") && combined.includes("PDF_E2E_EXTRACTED_TEXT"),
				"同批提取 PDF 正文",
				combined,
			);
			t.equal(await c.events("reply"), []);
			await setTakeover(ui, "on");
			const active = Promise.withResolvers<void>();
			m.plans.push(
				{ gate: active.promise, beforeGate: "正在整理销售周报", text: "，已核对销售额" },
				{ text: "销售周报和下周计划已整理完成" },
			);
			c.rows(c.yellow(106, "整理销售周报"));
			await ui.wait("正在整理销售周报", 10_000);
			t.equal(m.requests.length, 2);
			c.rows(c.yellow(107, "再附上下周计划"));
			await ui.wait("再附上下周计划", 8000);
			t.equal(m.requests.length, 2);
			t.equal(await c.events("reply"), []);
			active.resolve();
			await t.wait(async () => (await c.events("reply")).length >= 2, "补充后继续同一任务并回群", 12_000);
			t.equal(m.requests.length, 3);
			t.equal(m.requests[2].messages.filter(msg => msg.role === "user").map(textOf), [
				combined,
				"整理销售周报",
				"再附上下周计划",
			]);
			await setTakeover(ui, "off");
			m.plans.push({ text: "LOCAL_INPUT_RESTORED" });
			await enter(ui, "列出后续事项");
			await ui.wait("LOCAL_INPUT_RESTORED");
			t.equal(m.requests.length, 4);
			t.equal(
				(await c.events("reply")).map(e => [e.group, e.text, e.keyPresent]),
				[
					[yellowGroup, "【OMP】\n正在整理销售周报，已核对销售额", false],
					[yellowGroup, "【OMP】\n销售周报和下周计划已整理完成", false],
				],
			);
		},
		attached,
	),
];
