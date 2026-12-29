import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, fileList, forwardingClient, yellowGroup } from "../yellow-welink/client";
import { mobileInstruction, model, textOf } from "./model";

interface Editor {
	paste(text: string): Promise<void>;
	keys(key: string): Promise<void>;
	wait(text: string, ms?: number): Promise<string>;
}
async function submit(ui: Editor, line: string) {
	await ui.paste(line);
	await ui.wait(line, 6000);
	await ui.keys("enter");
}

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
		"空闲和忙时 PDF 正文中的密钥引用都保持原文，群里主动引用仍可授权",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env, { secrets: { enabled: "auto" } });
			const value = "synthetic-yellow-secret-421";
			t.secret(value);
			const added = await t.cli(["secrets", "add", "prod", "--stdin"], { env: m.env, stdin: value });
			t.equal(added.code, 0);
			const document = path.join(c.account, "ReceiveFiles", "reference.pdf");
			await Bun.write(document, pdf("DOCUMENT_REF @s:prod"));
			const files = fileList("reference.pdf", document);
			c.rows(c.yellow(100, "历史基线"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`);
			const active = Promise.withResolvers<void>();
			m.plans.push(
				{ beforeGate: "READING_DOCUMENT", gate: active.promise, text: " done" },
				{ text: "SECOND_DOCUMENT_DONE" },
				{ text: "TYPED_REFERENCE_DONE" },
			);
			c.rows(c.yellow(101, "总结附件", files));
			await ui.wait("READING_DOCUMENT", 12_000);
			c.rows(c.yellow(102, "再检查附件", files));
			await ui.wait("再检查附件", 10_000);
			active.resolve();
			await ui.wait("SECOND_DOCUMENT_DONE");
			for (const request of m.requests.slice(0, 2)) {
				const text = textOf(request.messages.filter(msg => msg.role === "user").at(-1));
				t.check(text.includes("DOCUMENT_REF") && text.includes("@s:prod"), "正文按原文交付", text);
			}
			c.rows(c.yellow(103, "主动引用 @s:prod"));
			await ui.wait("TYPED_REFERENCE_DONE", 10_000);
			const typed = textOf(m.requests[2].messages.filter(msg => msg.role === "user").at(-1));
			t.check(typed.includes("主动引用") && !typed.includes("@s:prod"), "主动引用转换为占位符", typed);
			t.equal(JSON.stringify(m.requests).includes(value), false);
		},
		attached,
	),
	test(
		"双向开关拒绝带值、非交互、两种 WeLink 同开及不可用依赖",
		async (t: Context) => {
			const c = await client(t);
			for (const [args, reason] of [
				[["--yellow-welink=on"], "--yellow-welink"],
				[["--yellow-welink", "--welink"], "不能同时使用"],
				[["--yellow-welink", "--mode", "rpc"], "仅支持交互模式"],
			] as const) {
				const rejected = await t.cli([...args], { env: c.env });
				t.check(rejected.code !== 0 && rejected.stderr.includes(reason), "非法参数非零退出并显示原因", rejected);
			}
			t.equal(
				(await c.events()).slice(c.baselineEvents).filter(e => ["client", "dll", "reply"].includes(e.kind)),
				[],
			);
			const m = await model(t, c.env);
			const launch = (overrides?: Record<string, string>) =>
				terminal(t, [...m.args, "--yellow-welink"], { env: { ...m.env, ...overrides }, cols: 118, rows: 35 });
			for (const [key, expected] of [
				["", "请先配置 WELINK_DB_KEY"],
				["invalid-test-key", "WELINK_DB_KEY 验证失败"],
			]) {
				const ui = await launch({ WELINK_DB_KEY: key });
				const screen = await ui.wait(expected);
				t.check(
					!screen.includes("WeLink 仅接收") && (!key || !screen.includes(key)),
					"启动失败且不回显密钥",
					screen,
				);
				await ui.close();
			}
			await c.control("client.pid", "offline");
			const offline = await launch();
			await offline.wait("请先启动并登录 WeLink");
			await offline.close();
			await c.control("client.pid", "4242");
			c.rows({ id: 90, group: "541", name: "重命名后的群", text: "无匹配群" });
			const missing = await launch();
			await missing.wait("当前账号找不到 yellowomp 群聊记录");
			await missing.close();
			c.rows(c.yellow(91, "合法群之一"), { id: 92, group: "542", name: "yellowomp", text: "同名群" });
			const duplicate = await launch();
			await duplicate.wait("找到多个 yellowomp 群");
			await duplicate.close();
			t.equal(await c.events("reply"), []);
			t.equal(m.requests, []);
		},
		attached,
	),

	test(
		"redomp 后台与黄区聊天互不抢锁；第二个 TUI 被拒绝、关闭持有者后可以连接",
		async (t: Context) => {
			const c = await forwardingClient(t);
			const m = await model(t, c.env);
			c.rows(c.red(98, "转发基线"), c.yellow(99, "聊天基线"));
			const start = await c.cli("start");
			t.check(start.stdout.includes("已启动 PID"), "redomp 模拟服务先正常启动", start);
			const listen = () => terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			const first = await listen();
			await first.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`);
			const second = await listen();
			const denied = await second.wait("本机已有 yellowomp 会话正在运行");
			t.check(!denied.includes("WeLink 仅接收"), "同机仅第一 TUI 显示连接状态", denied);
			const ordinary = await terminal(t, m.args, { env: m.env, cols: 118, rows: 35 });
			await ordinary.wait("yellow-fixture");
			m.plans.push({ text: "ORDINARY_LOCAL_ONLY" });
			await submit(ordinary, "普通启动不启用黄区聊天");
			const ordinaryScreen = await ordinary.wait("ORDINARY_LOCAL_ONLY");
			t.check(
				!ordinaryScreen.includes("WeLink 仅接收") && !ordinaryScreen.includes("本机已有 yellowomp"),
				"普通 TUI 不受机器聊天锁影响",
				ordinaryScreen,
			);
			t.equal(
				m.requests[0].messages.filter(msg => textOf(msg).includes(mobileInstruction)),
				[],
			);
			await ordinary.close();
			const intranet = await terminal(t, [...m.args, "--welink"], {
				env: { ...m.env, OMP_OFFLINE: "1" },
				cols: 118,
				rows: 35,
			});
			const innerScreen = await intranet.wait(/\.getsconfig|WeLink.*收件/);
			t.check(
				!innerScreen.includes("WeLink 仅接收") && !innerScreen.includes("本机已有 yellowomp"),
				"内网收件使用自己的入口且不初始化黄区聊天",
				innerScreen,
			);
			await intranet.close();
			const status = await c.cli("status");
			t.check(
				status.stdout.includes("运行中") && status.stdout.includes("ReD_ - OmP"),
				"普通和黄区 TUI 同时运行不影响 redomp",
				status,
			);
			await first.close();
			await second.close();
			const replacement = await listen();
			await replacement.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`);
			await replacement.close();
			t.equal((await c.cli("stop")).code, 0);
			t.equal(await c.events("reply"), []);
		},
		attached,
	),

	test(
		"最新群名、历史游标、读失败恢复与回显过滤只让正确消息和附件合成一个输入",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(
				{ id: 90, group: "987654", name: "yellowomp", text: "历史旧群" },
				{ id: 91, group: "987654", name: "已经更名", text: "不匹配旧群名" },
				c.yellow(100, "历史目标群不得执行"),
			);
			const cached = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cached);
			const pic = path.join(cached, "fixture.png");
			const document = path.join(cached, "fixture.pdf");
			const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAe2Q70AAAAAASUVORK5CYII=";
			await fs.writeFile(pic, Buffer.from(image, "base64"));
			await fs.writeFile(document, pdf("PDF_E2E_EXTRACTED_TEXT"));
			await fs.writeFile(path.join(cached, "same-name.pdf"), pdf("MUST_NOT_READ_NAMESAKE"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`);
			await submit(ui, "/welink");
			await ui.wait("WeLink 仅接收");
			await c.control("interrupt-history", "1");
			c.rows(c.yellow(101, "FROM_PHONE_E2E"));
			await t.wait(
				async () => (await c.events("message-read")).some(e => e.query?.endsWith("IN (101) ORDER BY RECORD_ID")),
				"手机记录先进入静默窗口",
				5000,
			);
			c.rows(c.yellow(102, "【OMP】手动回显"), {
				id: 104,
				group: "987654",
				name: "已经更名",
				text: "WRONG_GROUP_E2E",
			});
			await t.wait(
				async () => (await c.events("message-read")).some(e => e.interrupted),
				"模拟数据库中途读取失败",
				5000,
			);
			c.rows(c.yellow(103, "FROM_DESKTOP_E2E", fileList("fixture.png", pic)));
			await ui.wait(/读取 WeLink 历史库失败|WeLink 读取失败/);
			t.equal(m.requests.length, 0);
			m.plans.push({ text: "一条输入合并完成" });
			await fs.rm(path.join(c.root, "interrupt-history"));
			await ui.wait("一条输入合并完成");
			const received = m.requests[0].messages.filter(msg => msg.role === "user");
			t.equal(received.length, 1);
			const combined = textOf(received[0]);
			t.check(
				combined.includes("FROM_PHONE_E2E") &&
					combined.indexOf("FROM_DESKTOP_E2E") > combined.indexOf("FROM_PHONE_E2E") &&
					!combined.includes("WRONG_GROUP_E2E") &&
					!combined.includes("回显") &&
					!combined.includes("历史"),
				"同一输入保持手机和电脑顺序，不重复历史、不接受改名群或回显",
				received,
			);
			t.equal(combined.match(/FROM_PHONE_E2E/g)?.length, 1);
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
			c.rows(c.yellow(105, "【OMP】第一段"), c.yellow(106, "【OMP】第二段"));
			await t.wait(
				async () => (await c.events("message-read")).some(e => e.query?.includes("105,106")),
				"仅回显记录已经读过",
				5000,
			);
			m.plans.push({ text: "PDF_REQUEST_COMPLETE" });
			c.rows(
				c.yellow(107, "/welink on", fileList("fixture.pdf", document)),
				c.yellow(108, "辅助文件", fileList("same-name.pdf")),
			);
			const screen = await ui.wait("PDF_REQUEST_COMPLETE");
			t.check(screen.includes("WeLink 仅接收"), "群里发 /welink on 无法接管", screen);
			t.equal(m.requests.length, 2);
			const text = textOf(m.requests[1].messages.filter(msg => msg.role === "user").at(-1));
			t.check(
				text.includes("/welink on") &&
					text.includes("PDF_E2E_EXTRACTED_TEXT") &&
					!text.includes("MUST_NOT_READ_NAMESAKE"),
				"斜杠文字作为普通输入，PDF 被提取，未核验的同名 PDF 不被读取",
				text,
			);
			t.equal(await c.events("reply"), []);
		},
		attached,
	),

	test(
		"仅本机改变接管；在途请求不重发，普通回复按完成时接管状态发送",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			await fs.writeFile(path.join(t.cwd, "read-fixture.txt"), "TOOL_OUTPUT_MUST_NOT_RETURN_TO_GROUP");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait("WeLink 仅接收");
			const initial = Promise.withResolvers<void>();
			m.plans.push({ gate: initial.promise, text: "本地任务后续回复" });
			await submit(ui, "LOCAL_STARTED_BEFORE_TAKEOVER");
			await t.wait(() => m.requests.length === 1, "本机任务的请求已发出");
			await submit(ui, "/welink on");
			await ui.wait("WeLink 接管中", 6000);
			initial.resolve();
			await t.wait(async () => (await c.events("reply")).length === 1, "接管后完成的本机回答回群");
			await submit(ui, "LOCAL_DRAFT_MUST_STAY");
			const retained = await ui.wait("恢复本地输入");
			t.check(retained.includes("LOCAL_DRAFT_MUST_STAY"), "接管拦截本地提交但保留输入框草稿", retained);
			t.equal(m.requests.length, 1);
			await ui.keys("ctrl+u");
			const finish = Promise.withResolvers<void>();
			m.plans.push(
				{
					text: "群任务的第一完整进展",
					thinking: "PRIVATE_MODEL_REASON_E2E",
					tool: { name: "read", args: { path: "read-fixture.txt" } },
				},
				{ gate: finish.promise, text: "关掉接管后只在本机完成" },
			);
			c.rows(c.yellow(101, "/welink off"));
			await t.wait(() => m.requests.length === 3, "工具调用后模型发出下一请求但尚未完成", 12_000);
			await t.wait(async () => (await c.events("reply")).length === 2, "普通进展不等待后续工具和整轮结束", 5000);
			t.check(
				textOf(m.requests[1].messages.filter(msg => msg.role === "user").at(-1)).includes("/welink off"),
				"群内关闭命令作为模型输入",
				m.requests[1],
			);
			t.check(
				textOf(m.requests[2].messages.find(msg => msg.role === "tool")).includes(
					"TOOL_OUTPUT_MUST_NOT_RETURN_TO_GROUP",
				),
				"本机工具真实读取了合成文件",
				m.requests[2],
			);
			await submit(ui, "/welink off");
			await ui.wait("WeLink 仅接收");
			finish.resolve();
			await ui.wait("关掉接管后只在本机完成");
			m.plans.push({ text: "LOCAL_INPUT_RESTORED" });
			await submit(ui, "LOCAL_INPUT_AFTER_OFF");
			await ui.wait("LOCAL_INPUT_RESTORED");
			t.equal(m.requests.length, 4);
			t.equal(
				m.requests.map(request => request.messages.filter(msg => textOf(msg).includes(mobileInstruction)).length),
				[0, 1, 1, 0],
			);
			for (const i of [1, 2]) {
				const last = m.requests[i].messages.at(-1);
				t.check(
					last?.role === "developer" && textOf(last).includes(mobileInstruction),
					"每次接管请求末尾仅追加一个临时 Developer 提示",
					last,
				);
			}
			await submit(ui, "/welink on");
			await ui.wait("WeLink 接管中");
			c.rows(c.yellow(102, "/pwd"));
			await t.wait(async () => (await c.events("reply")).length === 3, "重新接管只发后到群命令的回复", 5000);
			t.equal(
				(await c.events("reply")).map(e => [e.group, e.text, e.keyPresent]),
				[
					[yellowGroup, "【OMP】\n本地任务后续回复", false],
					[yellowGroup, "【OMP】\n群任务的第一完整进展", false],
					[yellowGroup, `【OMP】\n${t.cwd}`, false],
				],
			);
		},
		attached,
	),
];
