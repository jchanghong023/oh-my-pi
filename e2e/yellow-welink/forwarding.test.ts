import * as fs from "node:fs/promises";
import * as path from "node:path";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";
import { type Context, test } from "../helpers/suite";
import { type BoundaryEvent, client as createClient, fileList } from "./client";

async function client(t: Context, instance?: string) {
	const fixture = await createClient(t, instance);
	// The startup probe needs a valid Windows image; uploads still go through the mock.
	await fs.copyFile(windowsSystemProgram("where.exe"), fixture.upload);
	return fixture;
}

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
	return { bytes, archive, names, md, transcript };
}

export default [
	test(
		"黄区命令仅提示用法；启动失败具体说明并释放租约",
		async (t: Context) => {
			const c = await client(t);
			const help = await c.cli();
			t.equal(help.code, 0);
			t.check(
				help.stdout.includes("start（启动）| stop（停止）| status（状态）") && help.stdout.includes("未运行"),
				"中文用法和未运行状态",
				help,
			);
			const unknown = await c.cli("listen");
			t.check(
				unknown.code !== 0 && unknown.stderr.includes("yellow-welink start"),
				"未知子命令显示用法、非零退出",
				unknown,
			);
			t.equal(
				(await c.events()).slice(c.baselineEvents).filter(e => ["client", "dll", "worker"].includes(e.kind)),
				[],
			);
			c.rows(c.red(100, "启动前消息"));
			for (const [override, reason] of [
				["", "请配置 WELINK_DB_KEY"],
				["not-the-fixture-key", "WELINK_DB_KEY 验证失败"],
			]) {
				const fail = await c.cli("start", { WELINK_DB_KEY: override });
				t.check(fail.code !== 0 && fail.stderr.includes(reason), "错误密钥给出具体非零结果", fail);
				if (override) t.check(!`${fail.stdout}${fail.stderr}`.includes(override), "错误输出不含测试密钥", fail);
			}
			await c.control("client.pid", "offline");
			const noClient = await c.cli("start");
			t.check(
				noClient.code !== 0 && noClient.stderr.includes("请先启动并登录 WeLink"),
				"客户端不可用时不启动",
				noClient,
			);
			await fs.writeFile(c.upload, "damaged executable");
			const broken = await c.cli("start");
			t.check(
				broken.code !== 0 && broken.stderr.includes("无法启动 GreeneTrans"),
				"损坏的上传工具在就绪前被拒绝",
				broken,
			);
			await fs.rm(c.upload);
			const noUpload = await c.cli("start");
			t.check(
				noUpload.code !== 0 && noUpload.stderr.includes("未找到 GreeneTrans"),
				"缺少上传工具时不启动",
				noUpload,
			);
			const status = await c.cli("status", { WELINK_DB_KEY: "" });
			t.check(
				status.stdout.includes("未运行") && status.stdout.includes("待发 0 条"),
				"启动失败后状态无运行实例或待发记录",
				status,
			);
			t.equal(await c.events("upload"), []);
		},
		{ exclusive: true, timeoutMs: 45_000 },
	),

	test(
		"跨独立用户目录并发启动只监听一次；正常终端退出后服务仍可查询与停止",
		async (t: Context) => {
			const a = await client(t, "first-home");
			const b = await client(t, "second-home");
			a.rows(a.red(100, "甲的启动基线"));
			b.rows(b.red(100, "乙的启动基线"));
			const both = await Promise.all([a.cli("start"), b.cli("start")]);
			const owners = both.map(start => start.stdout.match(/已启动 PID (\d+)/)?.[1]);
			t.equal(owners.filter(Boolean).length, 1);
			const index = owners[0] ? 0 : 1;
			const [owner, other] = index === 0 ? [a, b] : [b, a];
			t.check(both[1 - index].stdout.includes("本机已有黄区转发服务"), "另一用户目录被整机互斥拒绝", both);
			const noKey = { WELINK_DB_KEY: "" };
			const same = await owner.cli("start", noKey);
			t.check(
				same.stdout.includes(`PID ${owners[index]}`) && same.stdout.includes("ReD_ - OmP"),
				"重复启动返回原 PID 和实际匹配群名",
				same,
			);
			const privateStatus = await other.cli("status", noKey);
			t.check(
				privateStatus.stdout.includes("本机已有") &&
					!privateStatus.stdout.includes("PID") &&
					!privateStatus.stdout.includes("ReD_ - OmP"),
				"非所有者查不到 PID 和群名",
				privateStatus,
			);
			const badStop = await other.cli("stop", noKey);
			t.check(
				badStop.code !== 0 && badStop.stderr.includes("无法从当前账号停止"),
				"非所有者不可停止原实例",
				badStop,
			);
			const stopped = await owner.cli("stop", noKey);
			t.check(stopped.code === 0 && stopped.stdout.includes("已停止"), "所有者不提供密钥也可以停止", stopped);
			const again = await owner.cli("stop", noKey);
			t.check(again.code === 0 && again.stdout.includes("服务未运行"), "重复停止成功", again);
			const replacement = await other.cli("start");
			t.check(replacement.stdout.includes("已启动 PID"), "停止后另一用户目录可取得整机锁", replacement);
			t.equal((await other.cli("stop", noKey)).code, 0);
		},
		{ exclusive: true, timeoutMs: 45_000 },
	),

	test(
		"0、3、6 秒的多端消息按静默合批；附件限额和错目标回执不丢后续消息",
		async (t: Context) => {
			const c = await client(t);
			const dir = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(dir);
			const image = path.join(dir, "synthetic.png");
			const large = path.join(dir, "oversized.bin");
			await fs.writeFile(image, "fixture pixels");
			await fs.writeFile(path.join(dir, "same-name.bin"), "不得从别群拾取同名内容");
			await fs.writeFile(path.join(dir, "verified.bin"), "digest-confirmed fixture");
			const digest = new Bun.CryptoHasher("md5").update("digest-confirmed fixture").digest("hex");
			await fs.writeFile(large, "");
			await fs.truncate(large, 128 * 1024 * 1024 + 1);
			c.rows(c.red(100, "启动前的历史不得上传"));
			await c.control("upload.mode", "wrong");
			const start = await c.cli("start");
			t.check(start.code === 0 && start.stdout.includes("已启动 PID"), "模拟依赖就绪后启动成功", start);
			const staged = performance.now();
			c.rows(c.red(101, "手机新增正文"));
			await t.wait(() => performance.now() - staged >= 3000, "到第二条消息时间");
			c.rows(
				c.red(102, "电脑图片说明", fileList("synthetic.png", image)),
				c.red(103, "same-name.bin", fileList("same-name.bin")),
			);
			await t.wait(() => performance.now() - staged >= 6000, "到第三次消息时间");
			t.equal(await c.events("upload"), []);
			c.rows(
				c.red(104, "oversized.bin", fileList("oversized.bin", large)),
				c.red(105, "verified.bin", fileList("verified.bin", undefined, digest)),
				c.red(106, "超限后继续打包文字"),
				c.yellow(107, "禁止混入另一个群"),
			);
			const finalInput = performance.now();
			await t.wait(async () => (await c.events("upload")).length > 0, "静默期后上传一份 ZIP", 12_000);
			t.check(
				performance.now() - finalInput >= 5000,
				"最后新增记录静默满 5 秒后才交给上传工具",
				performance.now() - finalInput,
			);
			const [sent] = await c.events("upload");
			t.check(/^omp_welink_\d{13}_101_106\.zip$/.test(sent.name ?? ""), "归档命名包含毫秒与实际首尾记录 ID", sent);
			t.equal(sent.keyPresent, false);
			const zip = await unpack(sent);
			t.check(/^messages\/\d{4}-\d{2}-\d{2}_\d{6}_101-106\.md$/.test(zip.md), "带时间戳的单份 Markdown", zip.names);
			t.equal(zip.names, ["files/102_synthetic.png", "files/105_verified.bin", zip.md]);
			t.equal(
				new TextDecoder().decode((await zip.archive.readFile("files/102_synthetic.png")).bytes),
				"fixture pixels",
			);
			t.equal(
				new TextDecoder().decode((await zip.archive.readFile("files/105_verified.bin")).bytes),
				"digest-confirmed fixture",
			);
			const lines = zip.transcript
				.trimEnd()
				.split("\n")
				.map(line => line.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /, ""));
			t.equal(lines, [
				"手机新增正文",
				"电脑图片说明",
				"[图片] files/102_synthetic.png",
				"[文件] 未取到本地文件（same-name.bin）",
				"[文件] 附件超出内网收件大小限制，已跳过（oversized.bin）",
				"[文件] files/105_verified.bin",
				"超限后继续打包文字",
			]);
			const awaiting = await c.cli("status", { WELINK_DB_KEY: "" });
			t.check(
				awaiting.stdout.includes("上传中") &&
					awaiting.stdout.includes("待发 6 条") &&
					!awaiting.stdout.includes("上传成功"),
				"其他 ZIP 的 STOR/226 不能确认本批；仍可看到六条待发",
				awaiting,
			);
			await c.confirm(sent.name!);
			await t.wait(
				async () => (await c.cli("status")).stdout.includes("上传成功"),
				"本 ZIP 的新 STOR/226 确认上传",
				6000,
			);
			const confirmed = await c.cli("status");
			t.check(
				confirmed.stdout.includes("待发 0 条") &&
					!confirmed.stdout.includes("最近消息 无") &&
					confirmed.stdout.includes("当前错误 无"),
				"确认后移除待发项并显示最近消息与上传状态",
				confirmed,
			);
			t.equal((await c.events("upload")).length, 1);
			t.equal((await c.cli("stop")).code, 0);
			t.equal((await c.cli("start")).code, 0);
			const resumed = await c.cli("status");
			t.check(resumed.stdout.includes("上传成功"), "原群重启保留最近上传", resumed);
			t.equal((await c.cli("stop")).code, 0);
			c.rows({ id: 108, group: "65684", name: "redomp", text: "新群历史" });
			t.equal((await c.cli("start")).code, 0);
			const switched = await c.cli("status");
			t.check(
				switched.stdout.includes("群聊 redomp") &&
					switched.stdout.includes("最近消息 无") &&
					switched.stdout.includes("最近上传 无"),
				"新群不沿用原群消息和上传结果",
				switched,
			);
			t.equal((await c.cli("stop")).code, 0);
		},
		{ exclusive: true, timeoutMs: 55_000 },
	),

	test(
		"上传失败后停机并重启：第一个 ZIP 原样重发、积压按序、停机历史不回放",
		async (t: Context) => {
			const c = await client(t);
			const cache = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cache);
			const attachment = path.join(cache, "payload.bin");
			await fs.writeFile(attachment, "original payload");
			await c.control("upload.mode", "hold");
			c.rows(c.red(100, "启动前"));
			t.equal((await c.cli("start")).code, 0);
			c.rows(c.red(101, "第一次待确认", fileList("payload.bin", attachment)));
			await t.wait(async () => (await c.events("upload")).length === 1, "首批已交给模拟上传工具", 10_000);
			c.rows(c.red(102, "在途期间新增 102"), c.red(103, "在途期间新增 103"));
			await t.wait(
				async () => (await c.cli("status")).stdout.includes("待发 3 条"),
				"在途批次和后续记录均待发",
				5000,
			);
			t.equal((await c.events("upload")).length, 1);
			const stopping = c.cli("stop", { WELINK_DB_KEY: "" });
			await c.control("upload.release", "fail");
			const stopped = await stopping;
			t.check(
				stopped.code === 0 && stopped.stdout.includes("保留 3 条待发消息"),
				"停止等待在途失败并保留三条",
				stopped,
			);
			const failed = await c.cli("status");
			t.check(
				failed.stdout.includes("上传失败") && failed.stdout.includes("GreeneTrans 上传工具失败或超时"),
				"状态显示脱敏失败原因",
				failed,
			);
			c.rows(c.red(104, "停机期间，禁止回放"));
			await c.control("upload.mode", "ok");
			const alternative = path.join(path.dirname(c.account), "other-account");
			await fs.mkdir(alternative);
			await fs.copyFile(path.join(c.account, "history.db"), path.join(alternative, "history.db"));
			const otherAccount = await c.cli("start", { USERNAME: "other-account" });
			t.check(
				otherAccount.code !== 0 && otherAccount.stderr.includes("待发消息属于其他账号或群"),
				"不把待发包发给另一账号",
				otherAccount,
			);
			c.rows({ id: 105, group: "65684", name: "redomp", text: "同名但不同群号" });
			const otherGroup = await c.cli("start", { USERNAME: "synthetic-user" });
			t.check(
				otherGroup.code !== 0 && otherGroup.stderr.includes("待发消息属于其他账号或群"),
				"不把待发包发给另一群号",
				otherGroup,
			);
			const failedUploads = await c.events("upload");
			t.equal(failedUploads.length, 1);
			c.rows(c.red(106, "重新选择原群时的静默基线"));
			await fs.writeFile(attachment, "modified after failed upload");
			const originalName = failedUploads[0].name!;
			const zip = path.join(c.env.LOCALAPPDATA, "omp", "yellow-welink", originalName);
			await fs.rename(zip, `${zip}.saved`);
			t.equal((await c.cli("start", { USERNAME: "synthetic-user" })).code, 0);
			await t.wait(
				async () => {
					const status = await c.cli("status");
					return status.stdout.includes("原包丢失") && status.stdout.includes("待发 3 条");
				},
				"已上传但未确认的原包丢失时保留整队，提示恢复",
				6000,
			);
			t.equal((await c.cli("stop")).code, 0);
			t.equal((await c.events("upload")).length, 1);
			await fs.rename(`${zip}.saved`, zip);
			// Even an exact receipt written before this retry is not a receipt for this attempt.
			await c.confirm(originalName);
			await c.control("upload.mode", "wrong");
			const restarted = await c.cli("start", { USERNAME: "synthetic-user" });
			t.check(restarted.stdout.includes("已启动 PID"), "无确认批次可以安全恢复", restarted);
			c.rows(c.red(107, "重启以后才发现的消息"));
			await t.wait(async () => (await c.events("upload")).length >= 2, "重启先重发原包", 6000);
			const waitingForNewReceipt = await c.cli("status");
			t.check(
				waitingForNewReceipt.stdout.includes("上传中") && !waitingForNewReceipt.stdout.includes("上传成功"),
				"即使旧日志存在相同文件名的成功记录，仍等待本次确认",
				waitingForNewReceipt,
			);
			t.equal((await c.events("upload")).length, 2);
			await c.control("upload.mode", "ok");
			await c.confirm(originalName);
			await t.wait(async () => (await c.events("upload")).length >= 4, "原包、积压、重启新消息依次上传", 13_000);
			await t.wait(async () => (await c.cli("status")).stdout.includes("待发 0 条"), "所有上传收到确认", 6000);
			const uploads = await c.events("upload");
			t.equal(
				uploads.map(upload => upload.name?.replace(/^omp_welink_\d{13}_/, "")),
				["101_101.zip", "101_101.zip", "102_103.zip", "107_107.zip"],
			);
			t.equal(uploads[1].name, uploads[0].name);
			const [original, retry, backlog, fresh] = await Promise.all(uploads.map(unpack));
			t.equal(retry.bytes, original.bytes);
			t.check(
				backlog.transcript.indexOf("在途期间新增 102") >= 0 &&
					backlog.transcript.indexOf("在途期间新增 103") > backlog.transcript.indexOf("在途期间新增 102"),
				"积压记录存在且顺序正确",
				backlog.transcript,
			);
			t.check(
				fresh.transcript.includes("重启以后才发现的消息") && !fresh.transcript.includes("停机期间"),
				"只上传重启基线之后的新增记录",
				fresh.transcript,
			);
			t.equal((await c.cli("stop")).code, 0);
		},
		{ exclusive: true, timeoutMs: 55_000 },
	),

	test(
		"归档总大小和条目上限跳过后续超限附件，不丢消息正文",
		async (t: Context) => {
			const c = await client(t);
			const cache = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cache);
			const first = path.join(cache, "first.bin");
			const second = path.join(cache, "second.bin");
			const third = path.join(cache, "third.bin");
			const empty = path.join(cache, "empty.bin");
			for (const file of [first, second, third, empty]) await fs.writeFile(file, "");
			await fs.truncate(first, 128 * 1024 * 1024);
			await fs.truncate(second, 127 * 1024 * 1024);
			await fs.truncate(third, 1024 * 1024 - 2000);
			const longName = "资料".repeat(110) + ".txt";
			c.rows(c.red(100, "启动基线"));
			t.equal((await c.cli("start")).code, 0);
			c.rows(
				c.red(101, "first.bin", fileList("first.bin", first)),
				c.red(102, "second.bin", fileList("second.bin", second)),
				c.red(103, "third.bin", fileList("third.bin", third)),
				c.red(104, "", fileList(longName)),
				c.red(105, "", fileList(longName, first)),
				c.red(106, "", fileList(longName)),
				c.red(107, "", fileList("empty.bin", empty)),
				c.red(108, "有限额时仍有后续正文"),
			);
			await t.wait(async () => (await c.events("upload")).length >= 1, "含两份大型合成附件的首批完成封包", 22_000);
			const [firstUpload] = await c.events("upload");
			const zip = await unpack(firstUpload);
			t.equal(zip.names, ["files/101_first.bin", "files/102_second.bin", "files/107_empty.bin", zip.md]);
			t.check(
				zip.bytes.byteLength <= 256 * 1024 * 1024 &&
					[...zip.archive.indexEntries()].reduce((sum, entry) => sum + entry.size, 0) <= 256 * 1024 * 1024,
				"上传文件和解压后的全部内容均在收件限额内",
				zip.names,
			);
			t.check(
				zip.transcript.includes("已跳过（third.bin）") &&
					zip.transcript.includes(`未取到本地文件（${longName}）`) &&
					zip.transcript.includes(`已跳过（${longName}）`) &&
					zip.transcript.includes("有限额时仍有后续正文"),
				"超过包预算的单项被记录，后续正文保留",
				zip.transcript,
			);
			const files = fileList("empty.bin", empty);
			c.rows(
				...Array.from({ length: 10_000 }, (_, i) => c.red(200 + i, "empty.bin", files)),
				c.red(10_200, "达到条目上限之后的正文"),
			);
			await t.wait(async () => (await c.events("upload")).length >= 2, "超过条目上限的第二批仍成功封包", 32_000);
			const [, secondUpload] = await c.events("upload");
			const capped = await unpack(secondUpload);
			t.equal(capped.names.length, 10_000);
			t.check(
				capped.names.includes("files/10198_empty.bin") &&
					!capped.names.includes("files/10199_empty.bin") &&
					capped.transcript.includes("已跳过（empty.bin）") &&
					capped.transcript.includes("达到条目上限之后的正文"),
				"前 9,999 个附件加一份正文，跳过后续附件但保留说明和正文",
				capped.transcript.slice(-1000),
			);
			await t.wait(
				async () => (await c.cli("status")).stdout.includes("待发 0 条"),
				"限额批次成功确认后不会重试",
				6000,
			);
			t.equal((await c.events("upload")).length, 2);
			t.equal((await c.cli("stop")).code, 0);
		},
		{ exclusive: true, timeoutMs: 72_000 },
	),

	test(
		"后台异常终止后恢复原包；两个首次封包共享同一毫秒不会覆盖",
		async (t: Context) => {
			const c = await client(t);
			await c.control("fixed-seal-clock", "1797213600123");
			await c.control("upload.mode", "wrong");
			c.rows(c.red(100, "重启前历史"));
			const started = await c.cli("start");
			const oldPid = started.stdout.match(/已启动 PID (\d+)/)?.[1];
			t.check(oldPid, "启动独立后台并返回 PID", started);
			c.rows(c.red(101, "封包一的第一条"), c.red(102, "封包一的第二条"), c.red(103, "封包一的最后一条"));
			await t.wait(async () => (await c.events("upload")).length === 1, "首包开始上传", 10000);
			c.rows(c.red(104, "同毫秒的独立待发包"));
			await t.wait(
				async () => (await c.cli("status")).stdout.includes("待发 4 条"),
				"首包未确认且后续记录已持久化",
				5500,
			);
			const token = (await c.events("worker"))[0]?.token;
			t.check(token && /^[a-f0-9-]{36}$/.test(token), "存在本例独有的进程故障控制标识", token);
			await c.control(`crash-${token}`, "");
			await t.wait(async () => (await c.events("worker-crash")).length === 1, "模拟进程确实非正常退出", 4000);
			await t.wait(
				async () => {
					const state = await c.cli("status", { WELINK_DB_KEY: "" });
					return state.stdout.includes("未运行") && state.stdout.includes("待发 4 条");
				},
				"异常退出释放锁且四条待发仍可查询",
				5000,
			);
			await c.control("upload.mode", "ok");
			const replacement = await c.cli("start");
			t.check(
				replacement.stdout.includes("已启动 PID") && !replacement.stdout.includes(`PID ${oldPid}，`),
				"以新的后台进程恢复，而非返回崩溃实例",
				replacement,
			);
			await t.wait(
				async () => (await c.events("upload")).length >= 3,
				"原包和未封积压的第二包都成功交给上传进程",
				9000,
			);
			await t.wait(async () => (await c.cli("status")).stdout.includes("待发 0 条"), "两包通过各自回执确认", 6000);
			const uploads = await c.events("upload");
			t.equal(
				uploads.map(upload => upload.name),
				[
					"omp_welink_1797213600123_101_103.zip",
					"omp_welink_1797213600123_101_103.zip",
					"omp_welink_1797213600123_104_104.zip",
				],
			);
			const [first, retry, second] = await Promise.all(uploads.map(unpack));
			t.equal(retry.bytes, first.bytes);
			t.check(
				second.transcript.includes("同毫秒的独立待发包") && !second.transcript.includes("封包一"),
				"第二包包含单条后续消息，无覆盖或重复",
				second.transcript,
			);
			t.equal((await c.cli("stop")).code, 0);
		},
		{ exclusive: true, timeoutMs: 45_000 },
	),

	test(
		"确认超时保留原包，停止无响应报错而不误报已清理",
		async (t: Context) => {
			const c = await client(t);
			await c.control("virtual-steady-offset", "0");
			await c.control("upload.mode", "wrong");
			c.rows(c.red(100, "基线"));
			t.equal((await c.cli("start")).code, 0);
			c.rows(c.red(101, "等不到上传确认的原始记录"));
			await t.wait(
				async () => (await c.events("upload")).length === 1,
				"第一个外部上传返回但只有错误目标的确认",
				10000,
			);
			c.rows(c.red(102, "等待确认时接纳的后续记录"));
			await t.wait(async () => (await c.cli("status")).stdout.includes("待发 2 条"), "两部分都持续收取和保存", 5500);
			await c.control("virtual-steady-offset", "181000");
			await t.wait(
				async () => {
					const status = await c.cli("status");
					return status.stdout.includes("上传确认超时") && status.stdout.includes("待发 2 条");
				},
				"越过模拟的确认截止后，状态明确报超时且没有丢记录",
				7000,
			);
			await t.wait(async () => (await c.events("upload")).length >= 2, "未确认的原包继续重试", 6000);
			const stalled = await c.cli("stop", { WELINK_DB_KEY: "", OMP_E2E_YELLOW_VIRTUAL_STOP: "1" });
			t.check(
				stalled.code !== 0 && stalled.stderr.includes("服务未响应停止请求") && !stalled.stdout.includes("已停止"),
				"整个等待窗口内上传不返回确认：stop 非零且不误报已停止",
				stalled,
			);
			const uploads = await c.events("upload");
			t.equal(uploads.length, 2);
			t.equal(uploads[1].name, uploads[0].name);
			const [first, second] = await Promise.all(uploads.map(unpack));
			t.equal(second.bytes, first.bytes);
			await c.confirm(uploads[0].name!);
			await t.wait(
				async () => {
					const status = await c.cli("status");
					return status.stdout.includes("未运行") && status.stdout.includes("待发 1 条");
				},
				"当前上传后来确认；停止保留下一批等待重启",
				7000,
			);
			await c.control("upload.mode", "ok");
			t.equal((await c.cli("start")).code, 0);
			await t.wait(async () => (await c.events("upload")).length === 3, "重启后只发送尚未确认的后续记录", 7000);
			const recovered = (await c.events("upload")).at(-1);
			t.check(recovered?.name?.endsWith("_102_102.zip"), "不重发已确认记录", recovered);
			t.equal((await c.cli("stop")).code, 0);
		},
		{ exclusive: true, timeoutMs: 50_000 },
	),
];
