import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { type Context, test } from "../helpers/suite";
import { batch, greenTrans } from "./green-trans";
import { fixtureModel, isolatedHome, launch } from "./launch";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function samplePdf() {
	const content = `BT /F1 10 Tf 14 TL 12 180 Td (Fixture PDF text) Tj ${"T* (Another line in the isolated PDF.) Tj ".repeat(5)}ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 260 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	return Buffer.from(
		`${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
	);
}

async function quit(ui: { paste(text: string): Promise<void>; keys(key: string): Promise<void> }) {
	await ui.paste("/quit");
	await ui.keys("enter");
}

export default [
	test(
		"空闲收件合并文档并启动主会话，附件在首轮完成前进入 Steer",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const a = batch("1");
			const b = batch("10");
			const aZip = Buffer.from(
				await encodeArchive("zip", [
					["nested/a.md", "整理本周例会纪要"],
					["nested/child/b.txt", "附上各项任务的负责人"],
					["nested/report.pdf", samplePdf()],
					["nested/ignored.exe", "Ignored attachment fixture"],
				]),
			);
			const bZip = Buffer.from(
				await encodeArchive("zip", [
					["note.txt", "请加上这张现场照片"],
					["nested/pixel.png", Buffer.from(PNG, "base64")],
				]),
			);
			ftp.files.set(a, aZip);
			const ui = await launch(t, env);
			t.step("启动实际终端，从已发布 ZIP 自动发起首轮");
			await ui.wait(/\bWeLink\b/, 15_000);
			await t.wait(() => model.requests.length > 0 && !ftp.files.has(a), "收到首个模型请求并确认远端 A", 15_000);
			const initial = model.requests[0]?.messages?.filter(message => message.role === "user") ?? [];
			t.equal(initial.length, 1);
			const initialText = JSON.stringify(initial[0]?.content);
			for (const expected of ["整理本周例会纪要", "附上各项任务的负责人", "Fixture PDF text"])
				t.check(initialText.includes(expected), `同一条用户消息包含 ${expected}`, initialText);
			t.check(!initialText.includes("Ignored attachment fixture"), "忽略不支持的附件", initialText);

			ftp.files.set(b, bZip);
			await t.wait(() => !ftp.files.size, "首轮尚未完成时接收并确认图片", 12000);
			t.equal(ftp.connections, 1);
			await ui.wait("请加上这张现场照片", 12000);
			model.finishFirst();
			await t.wait(
				() => model.requests.some(request => JSON.stringify(request.messages).includes("data:image/")),
				"真实模型协议收到图片 Steer",
				12_000,
			);
			const imageRequest = model.requests.find(request => JSON.stringify(request.messages).includes("data:image/"));
			const imageMessage = imageRequest?.messages?.find(
				message => message.role === "user" && JSON.stringify(message.content).includes("data:image/"),
			);
			t.check(Array.isArray(imageMessage?.content), "图文批次为一条多媒体用户消息", imageMessage);
			t.check(
				JSON.stringify(imageMessage.content).includes("请加上这张现场照片"),
				"同一条用户消息包含照片和说明",
				imageMessage,
			);
			const messages = JSON.stringify(imageRequest?.messages);
			t.check(messages.includes("整理本周例会纪要"), "Steer 与 A 同属主会话上下文", messages);
			await ui.wait(/模拟回执 [2-9] 完成/, 12_000);
			await quit(ui);
			await t.wait(() => ftp.activeControls === 0, "实际退出时关闭空闲的 FTPS 控制连接");
			t.equal(
				ftp.requests.filter(r => r.command.startsWith("DELE ")).map(r => r.command),
				[`DELE ${a}`, `DELE ${b}`],
			);
			t.equal(model.rejected, []);
			t.equal(ftp.errors, []);
		},
		{ exclusive: true, timeoutMs: 60_000 },
	),
];
