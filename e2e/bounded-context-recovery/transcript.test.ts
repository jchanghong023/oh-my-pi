import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, configure, content, messages, prompt, provider, result, startup } from "./fixture";

export default [
	test("录音转写不上传超限正文，改读短片段仍可获得时间戳", async (t: Context) => {
		const ffmpeg = Bun.which("ffmpeg");
		if (!ffmpeg || !Bun.which("ffprobe")) t.block("录音转写需要 ffmpeg 和 ffprobe");
		const recording = await t.run([
			ffmpeg,
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"anoisesrc=d=20:seed=42",
			"recording.wav",
		]);
		t.check(recording.code === 0, "生成非静音录音", recording.stderr);
		const remote = provider(t, {
			http(frame, index) {
				if (JSON.stringify(frame.body.input).includes('"type":"input_audio"')) return answer("[0:00] Heard", index);
				if (index <= 2) {
					const target = index === 1 ? "recording.wav:transcript" : "recording.wav:5-6:transcript";
					return sse(toolEvents("read", JSON.stringify({ path: target }), `resp_${index}`, `call_${index}`));
				}
				return answer("DONE", index);
			},
		});
		await configure(t, remote.url);
		const models = Bun.file(path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"));
		const config = await models.json();
		const model = config.providers.openai.models[0];
		model.input = ["text", "audio"];
		// One-shot transcription uses the model's transport preference, not the chat session's.
		model.preferWebsockets = false;
		await Bun.write(models, JSON.stringify(config));
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"read",
			"--max-context",
			"200k",
			"--no-session",
		]);
		await prompt(t, client, "transcribe", "Transcribe recording.wav; try a shorter clip if needed.");
		await result(t, client, "transcribe");
		const tools = (await messages(t, client)).filter(msg => msg.role === "toolResult").map(content);
		t.check(tools[0]?.includes(":<start>-<end>:transcript"), "整段录音超限时提示缩短片段", tools);
		t.check(tools[1]?.includes("[00:05.0] Heard"), "短片段转写时间相对原录音", tools);
		const sizes = remote.requests.map(frame => frame.wireBytes);
		t.check(
			sizes.every(bytes => bytes !== undefined && bytes <= 100_000),
			"实际上传正文均在预算内",
			sizes,
		);
	}),
];
