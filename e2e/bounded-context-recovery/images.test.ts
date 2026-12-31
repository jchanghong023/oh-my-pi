import * as path from "node:path";
import { sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { submit, terminal, type Terminal } from "../helpers/terminal";
import { codexGateway, conversation, launch } from "./codex";
import { answer, content, messages, type ObjectFrame, type RequestFrame } from "./fixture";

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

async function prepareScreenshot(t: Context) {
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
	return { env, file, data };
}

function checkTextOnly(t: Context, frames: RequestFrame[], data: string) {
	for (const frame of frames) {
		const payload = JSON.stringify(frame.body);
		t.check(
			!payload.includes(data) &&
				!/"type":"(?:input_)?(?:image|video)"|data:(?:image|video)\/|iVBORw0KGgo|\/9j\/4AA/.test(payload),
			"无原图、视频、缩略图或 Base64 图片",
			{ model: frame.body.model, bytes: frame.bodyBytes },
		);
	}
}

async function imageTurn(t: Context) {
	const { env, data } = await prepareScreenshot(t);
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
				// Just below 80% of 480,000: the screenshot would trigger handoff, its OCR text will not.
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
				response.usage = { input_tokens: 383_100, output_tokens: 10, total_tokens: 383_110 };
				return sse(events);
			}
			if (!last.includes(ask)) return answer("工单核对", index);
			turns.push(body);
			const found = screenshotText(input).includes("736284");
			return answer(found ? "已找到编号" : "没有收到编号", index);
		},
		undefined,
		{ images: { noAutoResize: true }, composer: { predictions: false } },
	);
	t.step("真实终端输入框粘贴截图，发送后用户气泡仍显示图片附件");
	const ui = await terminal(gateway.context, launch, { env });
	await ui.wait("e2e-main", 10_000);
	await submit(ui, intro);
	await ui.wait("请发送工单截图。", 10_000);
	t.step("接近模型窗口的交接点时，按工单文字而非整张截图判断用量");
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
	checkTextOnly(t, [...gateway.http, ...gateway.summaries], data);
	t.equal(gateway.socket.upgrades.length, 0);
	t.equal(gateway.summaries.length, 0);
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
}

async function videoAndSideQuestion(t: Context) {
	const { env, file, data } = await prepareScreenshot(t);
	const ffmpeg = Bun.which("ffmpeg");
	if (!ffmpeg || !Bun.which("ffprobe")) t.block("视频预览需要 ffmpeg 和 ffprobe");
	t.step("把工单截图录成短视频，编号只出现在画面中");
	const clip = await t.run([
		ffmpeg,
		"-v",
		"error",
		"-loop",
		"1",
		"-i",
		file,
		"-vf",
		"crop=640:360:0:0",
		"-t",
		"3",
		"-pix_fmt",
		"yuv420p",
		"screen.mp4",
	]);
	t.check(clip.code === 0, "生成工单录屏", clip.stderr);
	const video = "请核对 @screen.mp4 画面中的工单号。";
	const side = "请读取 ticket.png，比对截图与录屏中的工单号。";
	function respond({ body }: RequestFrame, index: number) {
		const items = body.input as ObjectFrame[];
		const last = content(items.findLast(item => item.role === "user") ?? {});
		if (last.includes(side)) {
			const read = items.find(item => item.type === "function_call" && item.name === "read");
			if (!read)
				return sse(toolEvents("read", JSON.stringify({ path: "ticket.png" }), "resp_ticket", "call_ticket"));
			const result = items.find(item => item.type === "function_call_output" && item.call_id === read.call_id);
			return answer(
				result && JSON.stringify(result.output).includes("736284") ? "截图编号匹配" : "截图缺少编号",
				index,
			);
		}
		if (last.includes("screen.mp4") && items.some(item => content(item).includes(video))) {
			return answer(last.includes("736284") ? "录屏编号已确认" : "录屏缺少编号", index);
		}
		return answer("工单核对", index);
	}
	const gateway = await codexGateway(t, respond, undefined, { composer: { predictions: false } });
	const ui = await terminal(gateway.context, [...launch, "--no-title"], { env });
	await ui.wait("e2e-main", 10_000);
	t.step("通过 @ 引用录屏，模型从预览文字获得编号");
	await submit(ui, video);
	await ui.wait("录屏编号已确认", 20_000);
	t.step("在 /btw 里实际读取 PNG，旁路回答必须依据配对的读取结果");
	await submit(ui, `/btw ${side}`);
	await ui.wait("截图编号匹配", 20_000);
	t.equal(gateway.http.length, 3);
	checkTextOnly(t, [...gateway.http, ...gateway.summaries], data);
	t.equal(gateway.socket.upgrades.length, 0);
	t.equal(gateway.summaries.length, 0);
}

export default [
	test("受限会话输入框粘贴图片，聊天保留原图，模型只收到 jchocr 文字", imageTurn, { timeoutMs: 55_000 }),
	test("视频 @引用和 /btw 读图仅发送本机 jchocr 识别文字", videoAndSideQuestion, { timeoutMs: 65_000 }),
];
