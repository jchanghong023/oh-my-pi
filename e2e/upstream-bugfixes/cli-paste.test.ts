import * as path from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";
import { windowsExecutableFixture } from "./cli-windows-exe";

export default (
	[
		["视频", "mp4"],
		["音频", "wav"],
		["识别为纯音频的 WebM", "webm"],
	] as const
).map(([kind, extension]) =>
	test(`取消卡在${kind}探测的多路径粘贴时，先提交整批原路径`, async (t: Context) => {
		const mediaName = `cancel fixture.${extension}`;
		const media = path.join(t.cwd, mediaName);
		const image = path.join(t.cwd, "fallback fixture.png");
		const marker = path.join(t.dir, "ffprobe-started");
		const release = path.join(t.dir, "ffprobe-release");
		await Bun.write(media, "");
		await Bun.write(
			image,
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		const bin = await windowsExecutableFixture(
			t,
			"ffprobe",
			String.raw`using System;
using System.IO;
using System.Threading;
class Probe {
	static int Main(string[] args) {
		if (args[args.Length - 1].EndsWith(".webm") && Array.Exists(args, s => s.Contains("avg_frame_rate"))) {
			Console.WriteLine("{\"streams\":[{\"codec_type\":\"audio\",\"codec_name\":\"opus\"}],\"format\":{\"duration\":\"1.0\",\"format_name\":\"matroska,webm\"}}");
			return 0;
		}
		File.WriteAllText(Environment.GetEnvironmentVariable("OMP_PASTE_PROBE_STARTED"), "started");
		var release = Environment.GetEnvironmentVariable("OMP_PASTE_PROBE_RELEASE");
		while (!File.Exists(release)) Thread.Sleep(20);
		return 1;
	}
}
`,
		);
		t.defer(async () => {
			await Bun.write(release, "stop");
		});
		const fixture = await localModel(t, () => modelReply("PASTE_FIXTURE_DONE"));
		const ui = await terminal(t, [...fixture.args, "--no-session"], {
			cols: 120,
			rows: 38,
			env: {
				PATH: bin,
				OMP_PASTE_PROBE_STARTED: marker,
				OMP_PASTE_PROBE_RELEASE: release,
			},
		});
		await ui.wait(/fixture/i);
		t.step(`真实粘贴${kind}和图片路径，等待受控媒体探针启动但不返回`);
		await ui.paste([media, image].map(file => `"${file.replaceAll("\\", "/")}"`).join("\n"));
		await t.wait(() => Bun.file(marker).exists(), "目标媒体探针已启动且整批粘贴仍在处理中", 5_000);
		t.step("先排入回车与后续输入，再按 Esc 取消探测");
		await ui.keys("enter");
		await ui.type("NEXT_DRAFT_ONLY");
		await ui.keys("escape");
		await ui.wait("PASTE_FIXTURE_DONE");
		t.equal(fixture.requests.length, 1);
		const user = fixture.requests[0]?.messages.findLast(message => message.role === "user");
		const text = JSON.stringify(user?.content ?? "");
		t.check(
			text.indexOf(mediaName) >= 0 &&
				text.indexOf("fallback fixture.png") > text.indexOf(mediaName) &&
				!/NEXT_DRAFT_ONLY|image_url|input_audio/.test(text),
			"整批原路径按顺序随首条消息发送，后续文字不混入",
			user,
		);
		const screen = await ui.wait("NEXT_DRAFT_ONLY");
		t.check(screen.includes("NEXT_DRAFT_ONLY"), "后续文字显示在新草稿", screen);
	}),
);
