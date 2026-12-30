import * as path from "node:path";
import { sse, textEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { submit, terminal, type Terminal } from "../helpers/terminal";
import { codexGateway, conversation, launch } from "./codex";
import { answer, content, messages, type ObjectFrame } from "./fixture";

// The ticket number exists only as pixels. Nothing in the filename, prompt or model reply supplies it.
async function screenshot(t: Context) {
	const file = path.join(t.cwd, "ticket.png");
	const draw = await t.run([
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing
		$pic = [Drawing.Bitmap]::new(1920,1080)
		$graphics = [Drawing.Graphics]::FromImage($pic)
		$graphics.Clear([Drawing.Color]::White)
		$font = [Drawing.Font]::new('Arial',36)
		$graphics.DrawString('Ticket 736284',$font,[Drawing.Brushes]::Black,32,22)
		$pic.Save([IO.Path]::GetFullPath('ticket.png'),[Drawing.Imaging.ImageFormat]::Png)
		$font.Dispose(); $graphics.Dispose(); $pic.Dispose()`,
	]);
	t.check(draw.code === 0, "生成包含工单号的 PNG 截图", draw.stderr);
	return { file, data: (await Bun.file(file).bytes()).toBase64() };
}

// Terminal enhanced paste (OSC 5522): offer the PNG, then deliver its bytes directly to the composer.
async function pastePng(ui: Terminal, data: string) {
	const packet = (status: string) => `\x1b]5522;type=read:status=${status}\x1b\\`;
	const png = `DATA:mime=${Buffer.from("image/png").toBase64()}`;
	await ui.type(packet("OK") + packet(png) + packet("DONE"));
	await ui.wait(/#1\b/);
	await ui.type(packet("OK") + packet(`${png};${data}`) + packet("DONE"));
}

async function imageTurn(t: Context) {
	const { file, data } = await screenshot(t);
	t.step("用真实 jchocr 校验截图可识别，识别结果不传给 OMP");
	const ocr = Bun.which("jchocr", { PATH: t.env.PATH });
	if (!ocr) t.block("未安装 jchocr，无法实测本机截图识字");
	// WindowsApps discovery and the Xberg pipe use the Windows user's local data directory.
	// Keep HOME, OMP_CONFIG_ROOT, profile and session storage in the test sandbox.
	const { USERPROFILE, LOCALAPPDATA } = process.env;
	if (!USERPROFILE || !LOCALAPPDATA) t.block("缺少 jchocr 所需的 Windows 用户目录");
	const env = { USERPROFILE, LOCALAPPDATA, PI_CODEX_WEBSOCKET: "0" };
	const reference = await t.run([ocr, file], { env });
	if (reference.code !== 0) t.block(`本机 jchocr 无法识别测试图片：${reference.stderr}`);
	t.check(reference.stdout.includes("736284"), "jchocr 从截图中识别出 736284", reference.stdout);
	const intro = "接下来我会发工单截图，请帮我核对编号。";
	const ask = "请核对截图中的工单编号。";
	const again = "刚才的截图中有工单号吗？";
	const mention = "请再核对 @ticket.png 中的编号。";
	let handoffs = 0;
	let mentioned = false;
	const turns: ObjectFrame[] = [];
	const screenshotText = (input: ObjectFrame[]) => {
		const original = input.find(item => item.role === "user" && content(item).includes(ask));
		return original ? content(original).replace(ask, "") : "";
	};
	const gateway = await codexGateway(
		t,
		({ body }, index) => {
			const input = body.input as ObjectFrame[];
			const last = content(input.findLast(item => item.role === "user") ?? {});
			if (!conversation(body)) {
				if (body.tool_choice === "none" && JSON.stringify(input).includes(intro)) handoffs++;
				return answer("工单核对", index);
			}
			if (last.includes("ticket.png")) {
				mentioned = last.includes("736284") && input.some(item => content(item).includes(mention));
				return answer(mentioned ? "文件引用核对成功" : "文件引用没有编号", index);
			}
			if (last.includes(intro) || last.includes(again)) {
				// Just below 78,400: the screenshot would trigger handoff, its OCR text will not.
				if (last.includes(again)) turns.push(body);
				const events = textEvents(
					last.includes(again)
						? screenshotText(input).includes("736284")
							? "复核有编号"
							: "没有收到编号"
						: "请发送工单截图。",
					`resp_${index}`,
				);
				const response = events.at(-1)!.response as ObjectFrame;
				response.usage = { input_tokens: 77_500, output_tokens: 10, total_tokens: 77_510 };
				return sse(events);
			}
			if (!last.includes(ask)) return answer("工单核对", index);
			turns.push(body);
			const found = screenshotText(input).includes("736284");
			return answer(found ? "已找到编号" : "没有收到编号", index);
		},
		undefined,
		{ images: { noAutoResize: true } },
	);
	t.step("真实终端输入框粘贴截图，发送后用户气泡仍显示图片附件");
	const ui = await terminal(gateway.context, launch, { env });
	await ui.wait("e2e-main", 10_000);
	await submit(ui, intro);
	await ui.wait("请发送工单截图。", 10_000);
	t.step("接近 98k 窗口的交接点时，按工单文字而非整张截图判断用量");
	await pastePng(ui, data);
	await submit(ui, ask);
	const screen = await ui.wait(/已找到编号|没有收到编号/, 15_000);
	t.check(
		screen.includes(ask) && /#1\b/.test(screen) && !screen.includes("736284"),
		"聊天中保留图片和原问题，不替换为 OCR 文本",
		screen,
	);
	await submit(ui, again);
	await ui.wait(/复核有编号|刚才的截图中有工单号吗？[\s\S]*没有收到编号/, 10_000);
	t.step("同一张截图通过 @文件 引用也按识别文字计量，不提前交接");
	await submit(ui, mention);
	await ui.wait(/文件引用核对成功|文件引用没有编号/, 15_000);
	t.equal(mentioned, true);
	t.equal(handoffs, 0);
	await ui.close();
	t.step("重新打开同一会话，核对本地原图未被改写");
	const resumed = await rpc(gateway.context, ["--pi", "-c"], { env });
	const saved = (await messages(t, resumed)).find(
		message => message.role === "user" && content(message).includes(ask),
	);
	t.check(
		Array.isArray(saved?.content) && saved.content.some(block => block.type === "image" && block.data === data),
		"本地会话仍能取回原始 PNG",
		saved?.role,
	);
	t.equal(
		content(saved)
			.replace(/^<IMG\b[^>]*\/>\s*/i, "")
			.trim(),
		ask,
	);
	await resumed.close();
	t.step("首轮和追问只发送图片识别文字，所有模型请求都不携带图像");
	t.equal(turns.length, 2);
	for (const frame of [...gateway.http, ...gateway.summaries]) {
		const payload = JSON.stringify(frame.body);
		t.check(
			!payload.includes(data) && !payload.includes('"type":"input_image"') && !payload.includes("data:image/"),
			"无原图、缩略图或 Base64 图片",
			{ model: frame.body.model, bytes: frame.bodyBytes },
		);
	}
	for (const body of turns) {
		const input = body.input as ObjectFrame[];
		const text = screenshotText(input);
		t.check(
			text.includes("736284") && /ocr|image|<img\b|图片|图像|截图/i.test(text),
			"原用户问题中有注明图片来源的识别文字",
			text.slice(-320),
		);
		t.equal(input.map(content).join("\n").split("736284").length - 1, 1);
	}
	t.equal(gateway.summaries.length, 0);
}

export default [test("98k 输入框粘贴图片，聊天保留原图，模型只收到 jchocr 文字", imageTurn, { timeoutMs: 55_000 })];
