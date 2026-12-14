import * as logger from "@oh-my-pi/pi-utils/logger";
import { abortableSource } from "@oh-my-pi/pi-utils/abortable";
import { tryParseJson } from "@oh-my-pi/pi-utils/json";

export const replyPrefix = "【OMP】";

function* segments(text: string) {
	// Conservative UTF-8 byte budget including the marker. Never split a code point.
	const header = replyPrefix + "\n";
	let part = header;
	let size = Buffer.byteLength(header);
	for (const ch of text) {
		const bytes = Buffer.byteLength(ch);
		if (size + bytes > 2000) {
			yield part;
			part = header;
			size = Buffer.byteLength(header);
		}
		part += ch;
		size += bytes;
	}
	if (part !== header) yield part;
}

// A CLI error can echo the entire command, including the group and reply.
// Drain both pipes, retaining only a bounded prefix for local classification.
async function diagnostic(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
	const prefix = new Uint8Array(4096);
	let truncated = false;
	let size = 0;
	try {
		for await (const chunk of abortableSource(stream, signal)) {
			const slice = chunk.subarray(0, prefix.length - size);
			if (slice.length !== chunk.length) truncated = true;
			prefix.set(slice, size);
			size += slice.length;
		}
	} catch {
		return { category: "unavailable" };
	}
	if (!size) return { category: "empty" };
	const output = new TextDecoder().decode(prefix.subarray(0, size));
	const response = truncated ? null : tryParseJson<{ resultCode?: unknown }>(output);
	const code = response?.resultCode;
	const resultCode =
		code === undefined
			? undefined
			: (typeof code === "string" || typeof code === "number") && /^-?\d{1,12}$/.test(String(code))
				? String(code)
				: "other";
	return { category: classifyOutput(output), resultCode, truncated };
}

function classifyOutput(output: string) {
	if (/unauthorized|not logged in|未登录|登录失效|登录过期/i.test(output)) return "authentication";
	if (/forbidden|permission denied|无权限|权限不足/i.test(output)) return "permission";
	if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|网络异常/i.test(output)) return "network";
	if (/timed? ?out|超时/i.test(output)) return "timeout";
	if (/unknown (option|command)|invalid argument|参数错误/i.test(output)) return "arguments";
	return "unclassified";
}

export const replyFailures = {
	spawn: "回复工具启动失败",
	timeout: "回复超时",
	exit: "回复工具异常退出",
	rejected: "回复被服务端拒绝",
	groupMissing: "回复失败，目标群不存在（2130000472）",
};

export async function sendReply(
	command: string[],
	env: Record<string, string>,
	group: string,
	text: string,
	current: () => boolean,
	timeoutMs = 30000,
) {
	// Leave system proxy discovery to welink-cli. The caller shares env with other tools.
	const cliEnv = { ...env };
	for (const name of Object.keys(cliEnv)) {
		if (/(?:^|_)proxy$|^PI_PROXY_|^npm_config_noproxy$|^noProxy$/i.test(name)) delete cliEnv[name];
	}
	const replyId = crypto.randomUUID();
	let segment = 0;
	for (const part of segments(text)) {
		if (!current()) return;
		const context = {
			replyId,
			segment: ++segment,
			bytes: Buffer.byteLength(part),
			groupIdLength: group.length,
			timeoutMs,
		};
		logger.debug("WeLink send-to-group started", context);
		const start = performance.now();
		const signal = AbortSignal.timeout(timeoutMs);
		let stage: "spawn" | "exit" = "spawn";
		try {
			const child = Bun.spawn([...command, "im", "send-to-group", "--group-id", group, "--text", part], {
				env: cliEnv,
				windowsHide: true,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				signal,
				killSignal: "SIGKILL",
			});
			stage = "exit";
			const [exitCode, stderr, stdout] = await Promise.all([
				child.exited,
				diagnostic(child.stderr, signal),
				diagnostic(child.stdout, signal),
			]);
			const resultCode = stdout.resultCode ?? stderr.resultCode;
			const result = {
				...context,
				elapsedMs: Math.round(performance.now() - start),
				exitCode,
				signal: child.signalCode,
				resultCode,
			};
			// Preserve exit-code behavior for commands without a recognizable receipt. Keep sending subsequent segments in that case.
			const rejected = resultCode !== undefined && resultCode !== "0";
			if (!signal.aborted && exitCode === 0 && !child.signalCode && !rejected) {
				if (resultCode === undefined) {
					logger.warn("WeLink send-to-group exited without a recognized receipt", { ...result, stderr, stdout });
					continue;
				}
				logger.debug("WeLink send-to-group exited successfully", result);
				continue;
			}
			let reason: keyof typeof replyFailures = "exit";
			if (signal.aborted) reason = "timeout";
			else if (resultCode === "2130000472") reason = "groupMissing";
			else if (rejected) reason = "rejected";
			logger.warn("WeLink send-to-group failed", { ...result, reason, stderr, stdout });
			return reason;
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : undefined;
			const reason = signal.aborted ? "timeout" : stage;
			logger.warn("WeLink send-to-group failed", {
				...context,
				elapsedMs: Math.round(performance.now() - start),
				reason,
				code: typeof code === "string" && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : undefined,
			});
			return reason;
		}
	}
}
