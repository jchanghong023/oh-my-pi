import * as fs from "node:fs";
import * as path from "node:path";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { abortableSource } from "@oh-my-pi/pi-utils/abortable";
import { tryParseJson } from "@oh-my-pi/pi-utils/json";
import { classifyJsonPrefix } from "@oh-my-pi/pi-utils/json-parse";
import { $which, WhichCachePolicy } from "@oh-my-pi/pi-utils/which";

// Every reply includes a newline, which Bun rejects for Windows batch launchers.
// Resolve once when takeover starts. Never pass group messages through cmd.exe.
export function findReplyCli(searchPath = process.env.PATH): string[] | null {
	const options = { PATH: searchPath, requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass };
	const cli = $which("welink-cli", options);
	if (cli && /\.exe$/i.test(cli)) return [cli];
	if (cli) {
		const wrapper = path.join(
			path.dirname(cli),
			"node_modules",
			"@welink",
			"welink-cli",
			"scripts",
			"welink-cli-wrapper.js",
		);
		if (fs.existsSync(wrapper)) {
			const node = $which("node.exe", options);
			if (node) return [node, wrapper];
		}
	}
	const exe = $which("welink-cli.exe", options);
	return exe ? [exe] : null;
}

export const replyPrefix = "【OMP】";

function* segments(text: string) {
	const header = replyPrefix + "\n";
	const budget = 2000 - Buffer.byteLength(header);
	let part = "";
	let size = 0;
	for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
		const bytes = Buffer.byteLength(line);
		if (size + bytes > budget) {
			if (part.trim()) yield header + part;
			part = "";
			size = 0;
		}
		if (bytes <= budget) {
			part += line;
			size += bytes;
			continue;
		}
		// An oversized line cannot stay intact, but UTF-8 code points can.
		for (const ch of line) {
			const width = Buffer.byteLength(ch);
			if (size + width > budget) {
				if (part.trim()) yield header + part;
				part = "";
				size = 0;
			}
			part += ch;
			size += width;
		}
	}
	if (part.trim()) yield header + part;
}

const diagnosticBytes = 4096;
const maxReceiptBytes = 256 * 1024;

// Drain both pipes. Use a larger budget only for potential JSON receipts;
// classify a short sample and never return any raw CLI output to the logger.
async function diagnostic(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
	const decoder = new TextDecoder();
	let buffer = new Uint8Array(diagnosticBytes);
	let limit = maxReceiptBytes;
	let sample: string | undefined;
	let overflow = false;
	let size = 0;
	try {
		for await (const chunk of abortableSource(stream, signal)) {
			if (overflow) continue;
			const available = size + chunk.length;
			let offset = 0;
			if (available > diagnosticBytes && sample === undefined) {
				offset = diagnosticBytes - size;
				buffer.set(chunk.subarray(0, offset), size);
				size = diagnosticBytes;
				sample = decoder.decode(buffer);
				const first = sample.trimStart()[0];
				if (first !== undefined && (first !== "{" || classifyJsonPrefix(sample) === "invalid")) {
					limit = diagnosticBytes;
				}
			}
			overflow = available > limit;
			const end = Math.min(available, limit);
			if (end === size) continue;
			if (end > buffer.length) {
				const grown = new Uint8Array(Math.min(limit, Math.max(buffer.length * 2, end)));
				grown.set(buffer.subarray(0, size));
				buffer = grown;
			}
			buffer.set(chunk.subarray(offset, offset + end - size), size);
			size = end;
		}
	} catch {
		return { category: "unavailable" };
	}
	if (!size) return { category: "empty" };
	const output = size === diagnosticBytes && sample !== undefined ? sample : decoder.decode(buffer.subarray(0, size));
	const response = overflow ? null : tryParseJson<{ resultCode?: unknown }>(output);
	const code = response?.resultCode;
	const resultCode =
		code === undefined
			? undefined
			: (typeof code === "string" || typeof code === "number") && /^-?\d{1,12}$/.test(String(code))
				? String(code)
				: "other";
	const receiptTooLarge =
		overflow &&
		limit === maxReceiptBytes &&
		output.trimStart()[0] === "{" &&
		classifyJsonPrefix(output) !== "invalid";
	return {
		category: classifyOutput(sample ?? output),
		resultCode,
		truncated: size > diagnosticBytes || overflow,
		receiptTooLarge,
	};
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
	receiptTooLarge: "回复工具回执过长，无法确认发送结果",
};

export async function sendReply(
	command: string[],
	env: Record<string, string>,
	group: string,
	text: string,
	current: () => boolean | Promise<void>,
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
		// A pending transition only delays sending. Recheck synchronously before spawning the CLI.
		let ready = current();
		while (typeof ready !== "boolean") {
			await ready;
			ready = current();
		}
		if (!ready) return;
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
			const cleanExit = exitCode === 0 && !child.signalCode;
			const receiptTooLarge = stdout.receiptTooLarge || (stdout.resultCode === undefined && stderr.receiptTooLarge);
			if (!signal.aborted && cleanExit && !rejected && !receiptTooLarge) {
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
			else if (cleanExit && receiptTooLarge) reason = "receiptTooLarge";
			logger.warn("WeLink send-to-group failed", { ...result, reason, stderr, stdout });
			return reason;
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : undefined;
			const reason = signal.aborted ? "timeout" : stage;
			logger.warn("WeLink send-to-group failed", {
				...context,
				elapsedMs: Math.round(performance.now() - start),
				reason,
				nodeWrapper: command[1]?.endsWith("welink-cli-wrapper.js"),
				textHasNul: part.includes("\0"),
				code: typeof code === "string" && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : undefined,
			});
			return reason;
		}
	}
}
