import * as fs from "node:fs/promises";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { type Context, test } from "../helpers/suite";
import { batch, entry, greenTrans } from "./green-trans";
import { fixtureModel, isolatedHome, launch, queue } from "./launch";

const INBOX = { exclusive: true, timeoutMs: 45_000 };
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function zip(text: string) {
	return Buffer.from(await encodeArchive("zip", [["nested/message.md", text]]));
}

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

async function quiet(t: Context, activity: () => boolean) {
	const deadline = performance.now() + 3_200;
	// Silence has no positive event; end the observation at the first activity or one full polling interval.
	await t.wait(() => activity() || performance.now() >= deadline, "观察一个完整的收件轮询周期", 4_500);
	t.equal(activity(), false);
}

export default [
	test(
		"仅单次离线或给收件开关附值都不会启动收件器",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const result = await t.cli(["--offline", "--welink"], { env: { ...env, OMP_OFFLINE: "0" } });
			t.equal(result.code, 2);
			t.check(
				result.stderr.includes("--welink requires OMP_OFFLINE=1"),
				"提示必须设置 OMP_OFFLINE=1",
				result.stderr,
			);
			for (const flag of ["--welink=false", "--welink=0", "--welink=", "--welink=true"]) {
				const invalid = await t.cli([flag], { env });
				t.equal(invalid.code, 2);
				t.check(invalid.stderr.includes("--welink does not accept a value"), `拒绝 ${flag} 附值`, invalid.stderr);
			}
			const acp = await t.cli(["acp", "--welink=false"], { env });
			t.equal(acp.code, 2);
			t.equal(acp.stdout, "");
			t.check(acp.stderr.includes("--welink does not accept a value"), "ACP 在协议启动前报告无效参数", acp.stderr);
			const session = path.join(t.dir, "export.jsonl");
			const html = path.join(t.dir, "export.html");
			const header = { type: "session", version: 3, id: "export", timestamp: new Date().toISOString(), cwd: t.dir };
			await Bun.write(session, `${JSON.stringify(header)}\n`);
			for (const flags of [["--welink"], ["--output-schema", "--welink"]]) {
				const rejected = await t.cli([...flags, "--export", session, html], { env });
				t.equal(rejected.code, 2);
				t.check(rejected.stderr.includes("--welink"), "导出前拒绝非交互收件", rejected.stderr);
				t.equal(await Bun.file(html).exists(), false);
			}
			const exported = await t.cli(["--export", session, html], { env });
			t.equal(exported.code, 0);
			t.equal(await Bun.file(html).exists(), true);
			const rpc = await t.cli(["--mode", "rpc", "--welink"], { env });
			t.equal(rpc.code, 2);
			t.check(rpc.stderr.includes("--welink requires interactive mode"), "内网收件仍要求交互模式", rpc.stderr);
			t.equal(ftp.connections, 0);
		},
		INBOX,
	),

	test(
		"常规内网会话保留普通对话，不连接或创建收件队列",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const name = batch("31");
			ftp.files.set(name, await zip("Disabled inbox must not receive this."));
			const ui = await launch(t, env, "Ordinary local startup prompt");
			const screen = await ui.wait("模拟回执 1 完成", 15_000);
			t.check(!/\bWeLink\b/.test(screen), "普通启动底部不显示 WeLink 状态", screen);
			await quiet(t, () => ftp.connections !== 0);
			t.equal(await Bun.file(model.db).exists(), false);
			t.equal([...ftp.files.keys()], [name]);
			t.check(
				JSON.stringify(model.requests[0]?.messages).includes("Ordinary local startup prompt"),
				"正常消息送到本地模拟模型",
				model.requests,
			);
			await quit(ui);
		},
		INBOX,
	),

	test(
		"空闲收件合并文档并启动主会话，附件在首轮完成前进入 Steer，重启仍去重",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			model.holdFirst = true;
			const extractDir = path.join(t.dir, "mixed-attachments");
			await fs.mkdir(extractDir);
			const childEnv = { ...env, TEMP: extractDir, TMP: extractDir, TMPDIR: extractDir };
			const a = batch("1");
			const b = batch("10");
			const corrupted = batch("3");
			const unsupported = batch("4");
			const aZip = Buffer.from(
				await encodeArchive("zip", [
					["nested/a.md", "WeLink Markdown fixture"],
					["nested/child/b.txt", "WeLink plain text fixture"],
					["nested/report.pdf", samplePdf()],
					["nested/ignored.exe", "Ignored attachment fixture"],
				]),
			);
			const bZip = Buffer.from(await encodeArchive("zip", [["nested/pixel.png", Buffer.from(PNG, "base64")]]));
			ftp.files.set(a, aZip);
			const ui = await launch(t, childEnv, "--welink");
			t.step("启动实际终端，从已发布 ZIP 自动发起首轮");
			await ui.wait(/\bWeLink\b/, 15_000);
			await t.wait(() => model.requests.length > 0 && !ftp.files.has(a), "收到首个模型请求并确认远端 A", 15_000);
			const initial = model.requests[0]?.messages?.filter(message => message.role === "user") ?? [];
			t.equal(initial.length, 1);
			const initialText = JSON.stringify(initial[0]?.content);
			for (const expected of ["WeLink Markdown fixture", "WeLink plain text fixture", "Fixture PDF text"])
				t.check(initialText.includes(expected), `同一条用户消息包含 ${expected}`, initialText);
			t.check(!initialText.includes("Ignored attachment fixture"), "忽略不支持的附件", initialText);

			t.step("首轮保持进行中，跳过损坏包、无效图片和不支持的包，并接收仅图片的下一批");
			ftp.files.set(batch("2"), Buffer.from(await encodeArchive("zip", [["bad.png", "png"]])));
			ftp.files.set(corrupted, Buffer.from("not a ZIP"));
			ftp.files.set(
				unsupported,
				Buffer.from(await encodeArchive("zip", [["ignore.bin", "Unsupported archive fixture"]])),
			);
			await t.wait(() => !ftp.files.size && queue(model.db).pending.length === 0, "无效包均已出队", 12_000);
			t.equal(queue(model.db).last, Bun.MD5.hash(aZip, "hex"));
			ftp.files.set(b, bZip);
			const hashB = Bun.MD5.hash(bZip, "hex");
			await t.wait(
				() => !ftp.files.size && queue(model.db).last === hashB,
				"首轮未完成时已接收、记账并确认 B",
				12_000,
			);
			t.equal(queue(model.db).pending.length, 0);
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
			t.check(Array.isArray(imageMessage?.content), "仅图片批次为一条多媒体用户消息", imageMessage);
			t.equal(
				imageMessage.content.filter(
					part =>
						part?.type === "text" &&
						part.text?.trim() &&
						!/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(part.text),
				),
				[],
			);
			const messages = JSON.stringify(imageRequest?.messages);
			t.check(messages.includes("WeLink Markdown fixture"), "Steer 与 A 同属主会话上下文", messages);
			t.check(!messages.includes("Unsupported archive fixture"), "损坏和不支持内容未进入主会话", messages);
			await ui.wait(/模拟回执 [2-9] 完成/, 12_000);
			await quit(ui);
			await t.wait(() => ftp.activeControls === 0, "实际退出时关闭空闲的 FTPS 控制连接");
			await ui.close();

			t.step("重启后同字节不同文件名只确认，新批次继续执行");
			const duplicate = batch("11");
			const c = batch("12");
			const cZip = await zip("WeLink new delivery after restart");
			ftp.files.set(duplicate, bZip);
			ftp.files.set(c, cZip);
			const before = model.requests.length;
			const restarted = await launch(t, childEnv, "--welink");
			await t.wait(
				() =>
					!ftp.files.size &&
					model.requests
						.slice(before)
						.some(request => JSON.stringify(request.messages).includes("WeLink new delivery after restart")),
				"重启后确认重复包并发出新批的模型请求",
				15_000,
			);
			const calls = model.requests.slice(before);
			t.check(!JSON.stringify(calls).includes("data:image/"), "重启后不会再次投递最后成功的图片包", calls);
			t.equal(ftp.requests.filter(request => request.command === `DELE ${duplicate}`).length, 1);
			t.equal(
				(await fs.readdir(extractDir)).filter(name => name.startsWith("omp-welink-")),
				[],
			);
			await quit(restarted);
			t.equal(model.rejected, []);
			t.equal(ftp.errors, []);
		},
		{ ...INBOX, timeoutMs: 60_000 },
	),

	test(
		"登录和传输异常后重新发现，550 复用连接，严格按序持久化后按原名确认",
		async t => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const a = batch("2");
			const b = batch("10");
			const c = batch("9007199254740993");
			const dataA = await zip("Recovered message A");
			const dataB = await zip("Recovered message B");
			const dataC = await zip("Recovered message C");
			ftp.files.set(a, dataA);
			ftp.files.set(c, dataC);
			ftp.loginFailures = 1;
			ftp.list = () => {
				const lines = [
					`Type=file; ${batch("1")}`,
					`Type=file;Size=bad; ${batch("3")}`,
					`Type=dir;Size=0; ${batch("4")}`,
					entry("omp_welink.zip", 0),
					entry(`nested/${batch("5")}`, 0),
					entry(`${batch("6")}.tmp`, 0),
					entry(batch("07"), 0),
					entry(batch("8", "7"), 0),
					entry(`\x01${batch("9")}`, 0),
					entry("omp_welink_179841600000_3_3.zip", 0),
				];
				for (const [name, bytes] of [...ftp.files].reverse()) lines.push(entry(name, bytes.length));
				return { bytes: Buffer.from(lines.join("\r\n")), ...(ftp.listings === 1 ? { endCode: 426 } : {}) };
			};
			ftp.retrieve = name => {
				if (name === a) {
					if (ftp.listings === 2) return { bytes: dataA.subarray(0, 2) };
					if (ftp.listings === 3) return undefined;
					if (ftp.listings === 4) ftp.files.set(b, dataB);
				}
				const bytes = ftp.files.get(name);
				return bytes && { bytes };
			};
			const acknowledgments: { round: number; name: string; bStillPresent: boolean }[] = [];
			const missingPersistence: string[] = [];
			const seen = new Set<string>();
			ftp.delete = name => {
				const data = ftp.files.get(name);
				if (!data) return 450;
				const { pending, last } = queue(model.db);
				acknowledgments.push({ round: ftp.listings, name, bStillPresent: ftp.files.has(b) });
				if (!seen.has(name) && !pending.some(bytes => bytes.equals(data)) && last !== Bun.MD5.hash(data, "hex"))
					missingPersistence.push(name);
				seen.add(name);
				if (name === a && ftp.listings === 4) return 450;
				ftp.files.delete(name);
				return 250;
			};
			const ui = await launch(t, env, "--welink");
			await t.wait(() => !ftp.files.size, "下轮重新登录、重新列目录并确认所有有效批次", 25_000);
			const throughLastReceipt = ftp.requests.slice(
				0,
				1 + ftp.requests.findIndex(({ command }) => command === `DELE ${b}`),
			);
			const transfers = throughLastReceipt.filter(({ command }) => /^(MLSD|RETR |DELE )/.test(command));
			t.equal(
				transfers.map(x => x.command),
				[
					"MLSD",
					"MLSD",
					`RETR ${a}`,
					"MLSD",
					`RETR ${a}`,
					"MLSD",
					`RETR ${a}`,
					`DELE ${a}`,
					`RETR ${c}`,
					`DELE ${c}`,
					"MLSD",
					`RETR ${a}`,
					`DELE ${a}`,
					`RETR ${b}`,
					`DELE ${b}`,
				],
			);
			t.equal(
				transfers.filter(({ command }) => command === "MLSD").map(x => x.connection),
				[2, 3, 4, 4, 4],
			);
			t.equal(
				throughLastReceipt.filter(({ command }) => command === "PASV").length,
				transfers.filter(({ command }) => !command.startsWith("DELE ")).length,
			);
			t.equal(
				ftp.requests
					.filter(({ connection, command }) => connection === 4 && /^(USER|PASS|PBSZ|PROT|TYPE)\b/.test(command))
					.map(x => x.command),
				["USER welink-e2e-user", "PASS", "PBSZ 0", "PROT P", "TYPE I"],
			);
			t.equal(missingPersistence, []);
			t.equal(acknowledgments, [
				{ round: 4, name: a, bStillPresent: true },
				{ round: 4, name: c, bStillPresent: true },
				{ round: 5, name: a, bStillPresent: true },
				{ round: 5, name: b, bStillPresent: true },
			]);
			await quit(ui);
			await t.wait(() => ftp.activeControls === 0, "退出关闭完成异常恢复的 FTPS 连接");
			t.equal(ftp.errors, []);
		},
		INBOX,
	),

	test(
		"第一次完整空传输不确认，消失和 RETR 550 都重置计数，连续空包不饿死后续包",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const empty = batch("1");
			const next = batch("12");
			ftp.files.set(empty, Buffer.alloc(0));
			const nextZip = await zip("Delivery after an empty package");
			ftp.list = () => {
				if (ftp.listings === 2) return { bytes: Buffer.alloc(0) };
				if (ftp.listings >= 6 && ftp.files.has(empty)) ftp.files.set(next, nextZip);
				return { bytes: Buffer.from([...ftp.files].map(([name, data]) => entry(name, data.length)).join("\r\n")) };
			};
			ftp.retrieve = name => {
				if (name === empty && ftp.listings === 4) return undefined;
				const bytes = ftp.files.get(name);
				return bytes && { bytes };
			};
			const deletes: { round: number; name: string }[] = [];
			ftp.delete = name => {
				deletes.push({ round: ftp.listings, name });
				return ftp.files.delete(name) ? 250 : 450;
			};
			const ui = await launch(t, env, "--welink");
			await t.wait(() => deletes.some(item => item.name === next), "确认空包并继续领取下份归档", 24_000);
			t.equal(deletes, [
				{ round: 6, name: empty },
				{ round: 6, name: next },
			]);
			t.equal(ftp.requests.filter(({ command }) => command === `RETR ${empty}`).length, 5);
			t.equal(ftp.connections, 1);
			await t.wait(
				() => queue(model.db).pending.every(bytes => bytes.length > 0),
				"损坏的空归档不会占住队首",
				7_000,
			);
			const { pending, last } = queue(model.db);
			t.check(
				pending.some(bytes => bytes.equals(nextZip)) || last === Bun.MD5.hash(nextZip, "hex"),
				"下一份归档已持久化或已投递",
				{ pending: pending.length, last },
			);
			await quit(ui);
		},
		INBOX,
	),

	test(
		"首份暂不能解压时持续确认后续批次，恢复临时目录后重启按原队列投递",
		async t => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const temp = path.join(t.dir, "welink-extract");
			const saved = `${temp}-paused`;
			await fs.mkdir(temp);
			const childEnv = { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
			const first = await launch(t, childEnv, "--welink");
			await t.wait(() => ftp.listings > 0, "首轮空目录轮询完成");
			// A filesystem outage at the extraction boundary, not an injected queue or failed internal call.
			await fs.rename(temp, saved);
			await Bun.write(temp, "temporary path unavailable");
			const names = [batch("1"), batch("12"), batch("30")];
			const archives = await Promise.all(["Pending A", "Pending B", "Pending C"].map(zip));
			ftp.files.set(names[0], archives[0]);
			await t.wait(() => !ftp.files.has(names[0]), "A 已保存，远端收到确认");
			await first.wait(/WeLink delivery:/, 10_000);
			t.equal((await first.screen()).split("WeLink 收到新消息").length - 1, 1);
			const duplicate = batch("8");
			ftp.files.set(duplicate, archives[0]);
			await t.wait(() => !ftp.files.has(duplicate), "同内容异名的包已确认");
			const duplicateRound = ftp.listings;
			await t.wait(() => ftp.listings > duplicateRound, "观察重复包之后的完整轮询");
			t.equal((await first.screen()).split("WeLink 收到新消息").length - 1, 1);
			ftp.files.set(names[2], archives[2]);
			ftp.files.set(names[1], archives[1]);
			await t.wait(() => !ftp.files.size, "队首失败时 B 和 C 仍然可以领取确认");
			t.equal(
				queue(model.db).pending.map(bytes => bytes.toString("base64")),
				archives.map(bytes => bytes.toString("base64")),
			);
			t.equal(model.requests, []);
			await t.wait(
				async () => (await first.screen()).split("WeLink 收到新消息").length >= 3,
				"后续不同内容仍显示收件提示",
				4_000,
			);
			await quit(first);
			await t.wait(() => ftp.activeControls === 0, "退出关闭连接且保留收件队列");
			await first.close();
			await fs.rm(temp);
			await fs.rename(saved, temp);
			const restarted = await launch(t, childEnv, "--welink");
			await t.wait(
				() => queue(model.db).last === Bun.MD5.hash(archives[2], "hex"),
				"重启后依次接受全部积压消息",
				15_000,
			);
			// Acceptance is recorded before the asynchronous final request necessarily reaches the server.
			await t.wait(() => JSON.stringify(model.requests).includes("Pending C"), "本地模型收到恢复的 C");
			const delivered = model.requests.findLast(request => JSON.stringify(request.messages).includes("Pending C"));
			t.equal(
				delivered?.messages
					?.filter(message => message.role === "user")
					.map(message => JSON.stringify(message.content).match(/Pending [ABC]/)?.[0]),
				["Pending A", "Pending B", "Pending C"],
			);
			t.equal(queue(model.db).pending, []);
			t.equal(
				ftp.requests.filter(({ command }) => command.startsWith("RETR ")).map(x => x.command),
				[names[0], duplicate, names[1], names[2]].map(name => `RETR ${name}`),
			);
			await quit(restarted);
		},
		INBOX,
	),

	test(
		"持续传输超过控制链路空闲阈值仍可完成，退出中止下一份数据传输且不删除",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const a = batch("1");
			const b = batch("2");
			const payload = await zip("Archive received after more than thirty seconds");
			let started = 0;
			let deleted = 0;
			ftp.files.set(a, payload);
			ftp.retrieve = name => {
				if (name === b) return { bytes: payload, hold: "data" };
				started = performance.now();
				return { bytes: payload, chunkIntervalMs: 5_300 };
			};
			ftp.delete = name => {
				if (name === a) deleted = performance.now();
				return ftp.files.delete(name) ? 250 : 450;
			};
			const ui = await launch(t, env, "--welink", "Bare flag keeps this startup message");
			await ui.wait("模拟回执 1 完成", 15_000);
			t.check(
				JSON.stringify(model.requests[0]?.messages).includes("Bare flag keeps this startup message"),
				"裸收件开关保留其后的普通消息",
				model.requests,
			);
			await t.wait(() => deleted > 0, "持续有数据的长传输最终确认", 40_000);
			t.check(deleted - started > 30_000, "同一传输真实持续超过 30 秒", deleted - started);
			t.equal(ftp.connections, 1);
			const { pending, last } = queue(model.db);
			t.check(
				pending.some(bytes => bytes.equals(payload)) || last === Bun.MD5.hash(payload, "hex"),
				"长传输的完整归档已持久化或已投递",
				{ pending: pending.length, last },
			);
			ftp.files.set(b, payload);
			await t.wait(
				() => ftp.requests.some(({ command }) => command === `RETR ${b}`) && ftp.activeData === 1,
				"下一份进入尚未完成的加密传输",
			);
			await quit(ui);
			await t.wait(() => ftp.activeControls === 0 && ftp.activeData === 0, "退出主动关闭控制和数据连接", 4_000);
			await quiet(t, () => ftp.connections > 1);
			t.equal([...ftp.files.keys()], [b]);
			t.equal(
				ftp.requests.filter(({ command }) => command === `DELE ${b}`),
				[],
			);
		},
		{ ...INBOX, timeoutMs: 65_000 },
	),
	...(
		[
			["handshake", "FTPS 数据连接 TLS 握手停滞超时，保留远端文件并重新领取"],
			["data", "FTPS 数据停滞超时，保留远端文件并重新登录领取"],
			["completion", "FTPS 已传完但最终响应停滞超时，原包未经确认并重新领取"],
		] as const
	).map(([hold, title]) =>
		test(
			title,
			async (t: Context) => {
				const ftp = await greenTrans(t);
				const env = await isolatedHome(t);
				const model = await fixtureModel(t);
				const name = batch("5");
				const payload = await zip("FTPS timeout recovery fixture");
				ftp.files.set(name, payload);
				if (hold === "handshake") {
					const listing = ftp.list;
					ftp.list = () => {
						if (ftp.listings === 1) ftp.stallNextPassiveHandshake = true;
						return listing();
					};
				}
				let stalledAt = 0;
				let attempts = 0;
				ftp.retrieve = requested => {
					if (requested !== name) return undefined;
					if (++attempts === 1) {
						stalledAt = performance.now();
						return hold === "handshake" ? { bytes: payload } : { bytes: payload, hold };
					}
					return { bytes: payload };
				};
				const ui = await launch(t, env, "--welink");
				await t.wait(
					() => (hold === "handshake" ? stalledAt > 0 && ftp.stalledHandshakeAt > 0 : stalledAt > 0),
					hold === "handshake" ? "第一次 RETR 的数据端口收到 TLS ClientHello" : "第一次 RETR 已进入实际 TLS 传输",
				);
				await ui.wait(/WeLink download: GreenTrans timeout/, 35_000);
				const afterTimeout = performance.now() - (hold === "handshake" ? ftp.stalledHandshakeAt : stalledAt);
				t.check(afterTimeout >= 29_000, "停滞期间没有提前超时", afterTimeout);
				t.equal([...ftp.files.keys()], [name]);
				t.equal(queue(model.db).pending, []);
				if (hold === "handshake")
					await t.wait(() => ftp.stalledHandshakeClosed, "超时主动关闭尚未握手完成的数据 TCP 连接", 2_000);
				await t.wait(() => !ftp.files.has(name), "超时后下轮完整重取并确认", 8_000);
				const exchanges = ftp.requests.filter(
					({ command }) => command === `RETR ${name}` || command === `DELE ${name}`,
				);
				t.equal(exchanges, [
					{ connection: 1, command: `RETR ${name}` },
					{ connection: 2, command: `RETR ${name}` },
					{ connection: 2, command: `DELE ${name}` },
				]);
				const { pending, last } = queue(model.db);
				t.check(
					pending.some(bytes => bytes.equals(payload)) || last === Bun.MD5.hash(payload, "hex"),
					"只保存完整重取后的归档",
					{ pending: pending.length, last },
				);
				t.equal(ftp.errors, []);
				await quit(ui);
			},
			{ ...INBOX, timeoutMs: 52_000 },
		),
	),
];
