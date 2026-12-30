import * as fs from "node:fs/promises";
import * as path from "node:path";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import { type Context, test } from "../helpers/suite";
import { type BoundaryEvent, fileList, forwardingClient as client } from "./client";

async function unpack(upload: BoundaryEvent) {
	if (!upload.copy) throw new Error("模拟上传进程没有保存传入的 ZIP");
	const bytes = await Bun.file(upload.copy).bytes();
	const archive = await openArchive({ bytes, format: "zip" });
	const names = [...archive.indexEntries()]
		.filter(entry => !entry.isDirectory)
		.map(entry => entry.path)
		.sort();
	const md = names.find(name => name.startsWith("messages/"));
	if (!md) throw new Error("上传的 ZIP 没有消息记录");
	const transcript = new TextDecoder().decode((await archive.readFile(md)).bytes);
	return { archive, names, md, transcript };
}

export default [
	test(
		"查看黄区用法，启动后台转发合并多端文字、图片与文件，查询上传状态并停止",
		async (t: Context) => {
			const c = await client(t);
			const help = await c.cli();
			t.equal(help.code, 0);
			t.check(
				help.stdout.includes("start（启动）| stop（停止）| status（状态）") && help.stdout.includes("未运行"),
				"中文用法和未运行状态",
				help,
			);

			t.equal(await c.events("upload"), []);
			const dir = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(dir);
			const image = path.join(dir, "photo.png");
			const pixels = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
				"base64",
			);
			await fs.writeFile(image, pixels);
			await fs.writeFile(path.join(dir, "report.txt"), "会议记录");
			const digest = new Bun.CryptoHasher("md5").update("会议记录").digest("hex");
			c.rows(c.red(100, "上周会议纪要"));
			const start = await c.cli("start");
			t.check(start.code === 0 && start.stdout.includes("已启动 PID"), "模拟依赖就绪后启动成功", start);
			const pid = start.stdout.match(/已启动 PID (\d+)/)?.[1];
			t.check(pid, "服务返回后台 PID", start);
			c.rows(
				c.red(101, "请整理现场资料"),
				c.red(102, "现场照片", fileList("photo.png", image)),
				c.red(103, "report.txt", fileList("report.txt", undefined, digest)),
				c.yellow(107, "其他群的周报"),
			);
			await t.wait(async () => (await c.events("upload")).length > 0, "静默期后上传一份 ZIP", 12_000);
			const [sent] = await c.events("upload");
			t.check(/^omp_welink_\d{13}_101_103\.zip$/.test(sent.name ?? ""), "归档命名包含毫秒与实际首尾记录 ID", sent);
			t.equal(sent.keyPresent, false);
			const zip = await unpack(sent);
			t.check(/^messages\/\d{4}-\d{2}-\d{2}_\d{6}_101-103\.md$/.test(zip.md), "带时间戳的单份 Markdown", zip.names);
			t.equal(zip.names, ["files/102_photo.png", "files/103_report.txt", zip.md]);
			t.equal(Buffer.from((await zip.archive.readFile("files/102_photo.png")).bytes), pixels);
			t.equal(new TextDecoder().decode((await zip.archive.readFile("files/103_report.txt")).bytes), "会议记录");
			const lines = zip.transcript
				.trimEnd()
				.split("\n")
				.map(line => line.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /, ""));
			t.equal(lines, ["请整理现场资料", "现场照片", "[图片] files/102_photo.png", "[文件] files/103_report.txt"]);
			let confirmed = "";
			await t.wait(
				async () => {
					confirmed = (await c.cli("status", { WELINK_DB_KEY: "" })).stdout;
					return confirmed.includes("上传成功");
				},
				"本 ZIP 的新 STOR/226 确认上传",
				6000,
			);
			t.check(
				confirmed.includes(`PID ${pid}`) &&
					confirmed.includes("ReD_ - OmP") &&
					confirmed.includes("待发 0 条") &&
					!confirmed.includes("最近消息 无") &&
					confirmed.includes("当前错误 无"),
				"确认后移除待发项并显示最近消息与上传状态",
				confirmed,
			);
			t.equal((await c.events("upload")).length, 1);
			const stopped = await c.cli("stop", { WELINK_DB_KEY: "" });
			t.check(stopped.code === 0 && stopped.stdout.includes("已停止"), "无需密钥即可停止服务", stopped);
		},
		{ exclusive: true, timeoutMs: 55_000 },
	),
];
