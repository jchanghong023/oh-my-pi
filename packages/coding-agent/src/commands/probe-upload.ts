import type { Model } from "@oh-my-pi/pi-ai";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { probeUploadHelp } from "../cli/command-help";
import { openModelRuntime } from "../config/model-runtime";
import { Settings } from "../config/settings";

const MODEL = "gpt-6-luna";
const FIRST_BYTES = 80_000;
const STEP_BYTES = 5_000;

export default class ProbeUpload extends Command {
	static description = probeUploadHelp.description;
	static flags = {
		count: Flags.string({ description: "Maximum requests (default: continue until the first failure)" }),
	};
	static examples = ["omp probe-upload", "omp probe-upload --count 3"];

	async run(): Promise<void> {
		const { flags } = await this.parse(ProbeUpload);
		const count = flags.count === undefined ? Infinity : Number(flags.count);
		if (flags.count !== undefined && (!/^\d+$/.test(flags.count) || !Number.isSafeInteger(count) || count <= 0)) {
			throw new CliUsageError("--count requires a positive integer, e.g. --count 3");
		}

		let largest = 0;
		const controller = new AbortController();
		const cancel = () => controller.abort();
		process.once("SIGINT", cancel);
		try {
			const settings = await Settings.loadReadOnly({ cwd: getProjectDir() });
			const { modelRegistry, authStorage } = await openModelRuntime(settings, { useRegistrySettings: true });
			try {
				const model = modelRegistry.find("openai-codex", MODEL);
				if (model?.api !== "openai-codex-responses" || model.id !== MODEL) {
					throw new Error(`当前配置无法使用 openai-codex/${MODEL}`);
				}
				const apiKey = await modelRegistry.getApiKey(model, undefined, { signal: controller.signal });
				if (!apiKey) throw new Error("请先使用 /login 登录 OpenAI Codex");
				const send = transportFetch(model, undefined);
				process.stdout.write(`openai-codex/${MODEL} · medium · 每次请求都会消耗模型额度，按 Ctrl+C 停止。\n`);
				for (let i = 0; i < count; i++) {
					controller.signal.throwIfAborted();
					const bytes = FIRST_BYTES + i * STEP_BYTES;
					let status: number | undefined;
					const result = await streamOpenAICodexResponses(
						model as Model<"openai-codex-responses">,
						{ messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }] },
						{
							apiKey,
							reasoning: "medium",
							preferWebsockets: false,
							callerOwnsRetries: true,
							signal: controller.signal,
							// Skip automatic compression. JSON permits trailing whitespace, so the wire size
							// can vary without spending model context on a growing test message.
							headers: { "Content-Encoding": "identity" },
							fetch: async (input, init) => {
								if (typeof init?.body !== "string" || Buffer.byteLength(init.body) > bytes)
									throw new Error("无法按目标字节数构造 Codex 请求");
								const request = JSON.parse(init.body);
								if (request.model !== MODEL || request.reasoning?.effort !== "medium")
									throw new Error("当前模型不支持指定的 GPT-6 Luna medium 请求");
								const body = Buffer.alloc(bytes, 0x20);
								body.write(init.body);
								const headers = new Headers(init.headers);
								headers.delete("content-encoding");
								headers.delete("content-length");
								const response = await send(input, { ...init, headers, body, redirect: "manual" });
								status = response.status;
								return response;
							},
						},
					).result();
					if (result.stopReason !== "stop") {
						const reason = result.errorMessage?.split("\n", 1)[0] || result.stopReason;
						throw new Error(`${bytes} 字节 · ${status ? `HTTP ${status} · ` : ""}${reason}`);
					}
					largest = bytes;
					process.stdout.write(`${bytes} 字节 · 成功\n`);
				}
			} finally {
				modelRegistry.dispose();
				authStorage.close();
			}
		} catch (error) {
			process.stdout.write(`失败 · ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = controller.signal.aborted ? 130 : 1;
		} finally {
			process.off("SIGINT", cancel);
			process.stdout.write(
				largest
					? `最大成功上传：${largest} 字节（参考：OMP_MAX_UPLOAD_BYTES=${largest}）\n`
					: "没有成功的上传样本。\n",
			);
		}
	}
}
