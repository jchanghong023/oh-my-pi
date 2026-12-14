import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils/env";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { $which, WhichCachePolicy } from "@oh-my-pi/pi-utils/which";
import { PdfConverter } from "../markit/converters/pdf";
import type { InteractiveMode } from "../modes/interactive-mode";
import { assistantText } from "../modes/view-model/overlays/copy-targets";
import { getRunningSubagentBadgeAgentIds } from "../modes/view-model/overlays/running-subagent-badge";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { isTerminalTextAssistantAnswer } from "../session/queued-messages";
import { windowsSystemDirectory } from "../utils/windows-system-program";
import { imageMime } from "./inbox";
import { mainChatSender } from "./index";
import { clientPid, openHistory, TransferError, weLinkToolEnv } from "./yellow-history";
import { type Message, resolveAttachment } from "./yellow-transfer";

const prefix = "【OMP】";

export class ChatBatch {
	readonly messages: Message[] = [];
	#submitting = false;
	#last = 0;

	append(records: Message[], now: number) {
		for (const record of records) {
			if (record.text.trimStart().startsWith(prefix) || (!record.text.trim() && !record.files)) continue;
			this.messages.push(record);
			this.#last = now;
		}
	}
	ready(now: number) {
		return !this.#submitting && this.messages.length > 0 && now - this.#last >= 5000;
	}
	async submit(mode: InteractiveMode, account: string, valid: () => boolean) {
		this.#submitting = true;
		const records = this.messages.slice();
		let admitted = false;
		// The prompt promise may live for the entire run. Release on admission so
		// later batches can steer it, and never release a newer batch on settlement.
		const delivered = () => {
			admitted = true;
			this.messages.splice(0, records.length);
			this.#submitting = false;
		};
		try {
			const input = await prepare(account, records);
			if (!valid()) return;
			if (!input.text && !input.images.length) {
				delivered();
				return;
			}
			await mainChatSender(mode, valid)(input, () => {
				delivered();
				mode.showStatus("WeLink 收到新消息");
			});
		} catch {
			if (!admitted && valid()) mode.showWarning("WeLink 输入暂未接纳，稍后重试");
		} finally {
			if (!admitted) this.#submitting = false;
		}
	}
}

async function prepare(account: string, messages: Message[]) {
	const images: ImageContent[] = [];
	const lines: string[] = [];
	let total = 0;
	for (const message of messages) {
		try {
			const attachment = await resolveAttachment(account, message);
			if (!attachment) {
				if (message.text) lines.push(message.text);
				continue;
			}
			const { name, found } = attachment;
			if (message.text && !message.text.includes("/:um_begin") && message.text !== name) lines.push(message.text);
			const ext = path.extname(name || found?.file || "").toLowerCase();
			const mimeType = imageMime.get(ext);
			if (
				found &&
				found.size <= 128 * 1024 * 1024 &&
				total + found.size <= 256 * 1024 * 1024 &&
				(mimeType || ext === ".pdf")
			) {
				total += found.size;
				const bytes = Buffer.from(await Bun.file(found.file).arrayBuffer());
				if (mimeType) images.push({ type: "image", mimeType, data: bytes.toString("base64") });
				else lines.push((await new PdfConverter().convert(bytes, { filename: found.file })).markdown);
				continue;
			}
			lines.push("[附件不可用 " + name + "]");
		} catch {
			lines.push("[附件读取失败]");
		}
	}
	return { text: lines.join("\n\n"), images };
}

// Session agent_end already excludes pauses and retries. Other jobs visible in
// the TUI can outlive that run, so re-check on their existing notifications.
export function watchFinalAnswers(
	session: Pick<
		AgentSession,
		| "subscribe"
		| "subscribeWakeState"
		| "isRunActive"
		| "isStreaming"
		| "sessionTransitionGeneration"
		| "isSessionTransitioning"
	>,
	hasBackgroundJobs: () => boolean,
	send: (text: string) => void,
) {
	const registry = AgentRegistry.global();
	let generation = session.sessionTransitionGeneration;
	let pending: string | undefined;
	function finish() {
		if (!pending) return;
		if (session.isSessionTransitioning || generation !== session.sessionTransitionGeneration) {
			pending = undefined;
			return;
		}
		if (
			session.isRunActive ||
			session.isStreaming ||
			hasBackgroundJobs() ||
			getRunningSubagentBadgeAgentIds(registry).length
		)
			return;
		const text = pending;
		pending = undefined;
		send(text);
	}
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") {
			generation = session.sessionTransitionGeneration;
			pending = undefined;
		}
		if (event.type !== "agent_end") return;
		const last = event.messages.findLast(m => m.role === "assistant");
		pending = isTerminalTextAssistantAnswer(last) ? assistantText(last) : undefined;
		finish();
	});
	const wake = session.subscribeWakeState(finish);
	const changed = registry.onChange(finish);
	return () => {
		unsubscribe();
		wake();
		changed();
	};
}

function* segments(text: string) {
	// Conservative UTF-8 byte budget including the marker. Never split a code point.
	const header = prefix + "\n";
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

export async function startYellowChat(mode: InteractiveMode) {
	const { dialogSignal: signal, session } = mode;
	if (signal.aborted || mode.isShuttingDown) return;
	using cleanup = new DisposableStack();
	try {
		const key = $env.WELINK_DB_KEY?.trim();
		if (!key) throw new TransferError("请先配置 WELINK_DB_KEY");
		const lock = tryAcquireFileLock(path.join(windowsSystemDirectory(), "omp-yellow-welink-chat"));
		if (!lock) throw new TransferError("本机已有 yellowomp 会话正在运行");
		cleanup.defer(() => lock.release());
		const env = weLinkToolEnv();
		let client = await clientPid(env);
		if (!client) throw new TransferError("请先启动并登录 WeLink");
		let history = await openHistory(key, "yellowomp");
		cleanup.defer(() => history.close());
		if (signal.aborted) return;
		const { account, group } = history;
		let cursor = history.tail;
		let generation = session.sessionTransitionGeneration;
		let batch = new ChatBatch();
		let connected = true;
		let tool: string | null = null;
		let outgoing = Promise.resolve();
		let epoch = 0;
		const status = () => (tool ? "WeLink 接管中" : "WeLink 仅接收");
		const refresh = () => mode.setHookStatus("welink", status());
		const active = (origin: number) =>
			!signal.aborted &&
			!mode.isShuttingDown &&
			!session.isSessionTransitioning &&
			origin === session.sessionTransitionGeneration;
		mode.yellowChat = {
			get on() {
				return !!tool;
			},
			clear() {
				batch = new ChatBatch();
			},
			command(args) {
				if (args === "on") {
					const cli = $which("welink-cli", { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass });
					if (!cli) {
						mode.showWarning("找不到 welink-cli，无法开启 WeLink 接管");
						return;
					}
					tool = cli;
				} else if (args === "off") {
					tool = null;
					epoch++;
				} else if (args) {
					mode.showWarning("用法 /welink [on|off]");
					return;
				}
				refresh();
				mode.showStatus(status() + (tool ? "，当前任务完成后也会回复 yellowomp" : ""));
			},
		};
		cleanup.defer(() => {
			mode.yellowChat = undefined;
		});
		await mode.refreshSlashCommandState(undefined, session.slashCommands);
		if (signal.aborted) return;
		refresh();
		mode.showStatus("WeLink 已连接 yellowomp 群 " + group);
		function pause() {
			if (!connected) return;
			connected = false;
			epoch++;
			mode.showWarning("WeLink 已暂停收发，等待原账号和群恢复，可用 /welink off 关闭接管");
		}
		cleanup.defer(
			watchFinalAnswers(
				session,
				() => session.getAsyncJobSnapshot()?.running.some(job => job.agentId === undefined) ?? false,
				text => {
					const cli = tool;
					const origin = session.sessionTransitionGeneration;
					if (!cli || !active(origin) || !connected) return;
					const version = epoch;
					const current = () => active(origin) && connected && version === epoch;
					outgoing = outgoing
						.then(async () => {
							if (!current()) return;
							if ((await clientPid(env)) !== client) {
								pause();
								return;
							}
							for (const part of segments(text)) {
								if (!current()) return;
								const child = Bun.spawn([cli, "im", "send-to-group", "--group-id", group, "--text", part], {
									env,
									windowsHide: true,
									stdin: "ignore",
									stdout: "ignore",
									stderr: "ignore",
									timeout: 30000,
								});
								if ((await child.exited) !== 0) throw new TransferError("发送失败");
							}
						})
						.catch(() => {
							if (current()) mode.showWarning("WeLink 回复失败或超时，未自动重发");
						});
				},
			),
		);
		function resetInput() {
			cursor = history.tail;
			generation = session.sessionTransitionGeneration;
			batch = new ChatBatch();
			refresh();
		}
		// Capture the new baseline at the switch, before the next polling tick.
		cleanup.defer(
			session.onBeforeSessionSwitchHooks(() => ({
				commit() {
					if (connected) {
						try {
							resetInput();
						} catch {
							pause();
						}
					}
				},
				rollback() {},
			})),
		);
		let nextCheck = Date.now() + 5000;
		let warned = false;
		while (!signal.aborted && !mode.isShuttingDown) {
			await Bun.sleep(1000);
			if (signal.aborted) break;
			try {
				if (!connected || Date.now() >= nextCheck) {
					const pid = await clientPid(env);
					if (!pid || pid !== client) pause();
					if (!pid) continue;
					nextCheck = Date.now() + 5000;
					if (!connected) {
						const reopened = await openHistory(key, "yellowomp");
						if (reopened.account !== account || reopened.group !== group) {
							reopened.close();
							throw new TransferError("WeLink 账号或群已变更，未自动切换");
						}
						history.close();
						history = reopened;
						client = pid;
						connected = true;
						mode.showStatus("WeLink 已恢复 yellowomp 群 " + group);
					}
				}
				if (signal.aborted || session.isSessionTransitioning) continue;
				if (generation !== session.sessionTransitionGeneration) resetInput();
				const ids = history.after(cursor);
				if (ids.length) {
					batch.append(history.messages(ids), Date.now());
					cursor = ids[ids.length - 1];
				}
				warned = false;
				if (!batch.ready(Date.now()) || (!session.isStreaming && mode.hasPendingSubmission())) continue;
				const pending = batch;
				const valid = () => active(generation) && connected && pending === batch;
				void pending.submit(mode, account, valid);
			} catch (error) {
				if (!warned) mode.showWarning(error instanceof TransferError ? error.message : "WeLink 读取失败，稍后重试");
				warned = true;
			}
		}
	} catch (error) {
		if (!signal.aborted)
			mode.showWarning(
				error instanceof TransferError ? error.message : "WeLink 启动失败，请检查客户端和 wxsqlite.dll",
			);
	}
}
