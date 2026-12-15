import * as path from "node:path";
import type { DeveloperMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { logger, parseHeifImageMimeType } from "@oh-my-pi/pi-utils";
import { $env } from "@oh-my-pi/pi-utils/env";
import { PdfConverter } from "../markit/converters/pdf";
import type { InteractiveMode } from "../modes/interactive-mode";
import { assistantText } from "../modes/view-model/overlays/copy-targets";
import { getRunningSubagentBadgeAgentIds } from "../modes/view-model/overlays/running-subagent-badge";
import replyFormat from "../prompts/session/yellow-welink-reply.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { isTerminalTextAssistantAnswer } from "../session/queued-messages";
import { loadHeifImageInput, loadTranscodedImageInput } from "../utils/image-loading";
import { windowsSystemDirectory } from "../utils/windows-system-program";
import { imageMime } from "./inbox";
import { mainChatSender } from "./index";
import { YellowCommands } from "./yellow-commands";
import { clientPid, openHistory, TransferError, tryAcquireWeLinkLock, weLinkToolEnv } from "./yellow-history";
import { findReplyCli, replyFailures, replyPrefix, sendReply } from "./yellow-reply";
import { type Message, resolveAttachment } from "./yellow-transfer";

export class ChatBatch {
	readonly messages: Message[] = [];
	#submitting = false;
	#last = 0;
	#retryAt = 0;

	append(records: Message[], now: number) {
		for (const record of records) {
			if (record.text.trimStart().startsWith(replyPrefix) || (!record.text.trim() && !record.files)) continue;
			this.messages.push(record);
			this.#last = now;
		}
	}
	ready(now: number) {
		return !this.#submitting && this.messages.length > 0 && now >= this.#retryAt && now - this.#last >= 2000;
	}
	async submit(mode: InteractiveMode, account: string, valid: () => boolean) {
		this.#submitting = true;
		const records = this.messages.slice();
		let admitted = false;
		// The prompt promise may live for the entire run. Release on admission so
		// later batches can steer it, and never release a newer batch on settlement.
		const delivered = () => {
			admitted = true;
			this.#retryAt = 0;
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
			if (!admitted && valid()) {
				if (!this.#retryAt) mode.showWarning("WeLink 输入暂未接纳，稍后重试");
				this.#retryAt = Date.now() + 10000;
			}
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
			const transcode = ext === ".bmp" || ext === ".heic" || ext === ".heif";
			if (
				!found ||
				found.size > 128 * 1024 * 1024 ||
				total + found.size > 256 * 1024 * 1024 ||
				(!mimeType && !transcode && ext !== ".pdf")
			) {
				lines.push("[附件不可用 " + name + "]");
				continue;
			}
			total += found.size;
			const file = Bun.file(found.file);
			if (transcode) {
				const options = { path: found.file, resolvedPath: found.file, cwd: account, autoResize: true };
				const detectedMimeType =
					ext === ".bmp" ? "image/bmp" : parseHeifImageMimeType(await file.slice(0, 512).bytes());
				if (!detectedMimeType) {
					lines.push("[附件不可用 " + name + "]");
					continue;
				}
				const image =
					detectedMimeType === "image/bmp"
						? await loadTranscodedImageInput({ ...options, detectedMimeType })
						: await loadHeifImageInput({ ...options, detectedMimeType });
				images.push({ type: "image", mimeType: image.mimeType, data: image.data });
			} else if (mimeType) images.push({ type: "image", mimeType, data: (await file.bytes()).toBase64() });
			else
				lines.push(
					(await new PdfConverter().convert(Buffer.from(await file.arrayBuffer()), { filename: found.file }))
						.markdown,
				);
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
	let generation: number | undefined = session.sessionTransitionGeneration;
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
	return {
		cancel() {
			// Esc ends a paused run with its last normal answer, not an aborted message.
			const waiting = pending !== undefined;
			generation = undefined;
			pending = undefined;
			return waiting;
		},
		[Symbol.dispose]() {
			unsubscribe();
			wake();
			changed();
		},
	};
}

/** Keep the mobile format instruction out of the session and the reusable request prefix. */
export function installReplyFormat(agent: AgentSession["agent"], isOn: () => boolean) {
	return agent.addBeforeModelCall(context => {
		if (!isOn()) return;
		const reminder: DeveloperMessage = { role: "developer", content: replyFormat.trim(), timestamp: Date.now() };
		markPerCallContextMessage(reminder);
		context.messages = [...context.messages, reminder];
	});
}

export async function startYellowChat(mode: InteractiveMode) {
	// Stop only on a committed exit: a refused or cancelled close leaves the session running.
	const { exitSignal: signal, session } = mode;
	if (signal.aborted) return;
	using cleanup = new DisposableStack();
	try {
		const key = $env.WELINK_DB_KEY?.trim();
		if (!key) throw new TransferError("请先配置 WELINK_DB_KEY");
		const lock = tryAcquireWeLinkLock(path.join(windowsSystemDirectory(), "omp-yellow-welink-chat"));
		if (!lock) throw new TransferError("本机已有 yellowomp 会话正在运行");
		cleanup.defer(() => lock.release());
		const env = weLinkToolEnv();
		let client = await clientPid(env);
		if (!client) throw new TransferError("请先启动并登录 WeLink");
		let history = await openHistory(key, "yellowomp");
		cleanup.defer(() => history.close());
		if (signal.aborted) return;
		const { account, group } = history;
		let cursor: number | undefined = history.tail;
		let sessionId = mode.sessionManager.getSessionId();
		let cwd = mode.sessionManager.getCwd();
		let batch = new ChatBatch();
		let connected = true;
		let takeover: YellowCommands | null = null;
		cleanup.defer(installReplyFormat(session.agent, () => !!takeover));
		let outgoing = Promise.resolve();
		let epoch = 0;
		const status = () => (takeover ? "WeLink 接管中" : "WeLink 仅接收");
		const refresh = () => mode.setHookStatus("welink", status());
		const active = (origin: number) =>
			!signal.aborted &&
			!mode.isShuttingDown &&
			!session.isSessionTransitioning &&
			origin === session.sessionTransitionGeneration;
		mode.yellowChat = {
			get on() {
				return !!takeover;
			},
			clear() {
				batch = new ChatBatch();
			},
			cancelAnswer: () => answers.cancel(),
			command(args) {
				if (args === "on") {
					const cli = findReplyCli();
					if (!cli) {
						logger.warn("WeLink welink-cli not found");
						mode.showWarning("找不到可直接启动的 welink-cli，请检查 Node.js 或 welink-cli.exe");
						return;
					}
					takeover ??= new YellowCommands(cli);
				} else if (args === "off") {
					takeover = null;
					epoch++;
				} else if (args) {
					mode.showWarning("用法 /welink [on|off]");
					return;
				}
				refresh();
				mode.showStatus(status() + (takeover ? "，当前任务完成后也会回复 " + history.groupName : ""));
			},
		};
		cleanup.defer(() => {
			mode.yellowChat = undefined;
		});
		refresh();
		mode.showStatus(`WeLink 已连接 ${history.groupName} 群 ${group}`);
		function pause() {
			if (!connected) return;
			connected = false;
			epoch++;
			mode.showWarning("WeLink 已暂停收发，等待原账号和群恢复，可用 /welink off 关闭接管");
		}
		function reply(text: string) {
			const cli = takeover?.cli;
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
					const reason = await sendReply(cli, env, group, text, current);
					if (!reason || !current()) return;
					mode.showWarning("WeLink " + replyFailures[reason] + "，未自动重发");
				})
				.catch(() => {
					logger.warn("WeLink reply preparation failed");
					if (current()) mode.showWarning("WeLink 回复准备失败，未自动重发");
				});
		}
		const answers = cleanup.use(
			watchFinalAnswers(
				session,
				() => session.getAsyncJobSnapshot()?.running.some(job => job.agentId === undefined) ?? false,
				reply,
			),
		);
		function resetInput() {
			sessionId = mode.sessionManager.getSessionId();
			cwd = mode.sessionManager.getCwd();
			batch = new ChatBatch();
			cursor = undefined;
			if (connected) cursor = history.tail;
			refresh();
		}
		// Capture the new baseline at the switch, before the next polling tick.
		cleanup.defer(
			session.onBeforeSessionSwitchHooks(() => ({
				commit() {
					try {
						resetInput();
					} catch {
						pause();
					}
				},
				rollback() {},
			})),
		);
		const poll = async () => {
			let nextCheck = performance.now() + 5000;
			let warned = false;
			while (!signal.aborted) {
				await Bun.sleep(1000);
				if (signal.aborted) break;
				// A close awaiting confirmation may still be refused: pause without consuming the cursor.
				if (mode.isShuttingDown) continue;
				try {
					if (performance.now() >= nextCheck) {
						nextCheck = performance.now() + 5000;
						const pid = await clientPid(env);
						if (!pid || pid !== client) pause();
						if (!pid) continue;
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
							mode.showStatus(`WeLink 已恢复 ${history.groupName} 群 ${group}`);
						}
					}
					if (signal.aborted || mode.isShuttingDown || session.isSessionTransitioning) continue;
					// A rejected switch also increments the transition counter. Only a committed
					// switch (above), fork or project move can invalidate the input baseline.
					if (sessionId !== mode.sessionManager.getSessionId() || cwd !== mode.sessionManager.getCwd())
						resetInput();
					if (!connected) continue;
					if (cursor === undefined) {
						cursor = history.tail;
						mode.showWarning("WeLink 切换会话时无法确定收件位置，可能跳过了群消息，请重新发送");
					}
					const origin = session.sessionTransitionGeneration;
					const ids = history.after(cursor);
					if (ids.length) {
						for (const record of history.messages(ids)) {
							if (!active(origin) || !connected) break;
							cursor = record.id;
							if (takeover && record.text.trimStart().startsWith("/")) {
								const control = takeover;
								const current = () => active(origin) && control === takeover && connected;
								const result = await control
									.run(mode, record, batch.messages.length > 0, current)
									.catch(() => "命令执行失败，请检查本机状态");
								if (result !== undefined) {
									if (control === takeover) reply(result);
									continue;
								}
							}
							batch.append([record], Date.now());
						}
					}
					warned = false;
					if (!batch.ready(Date.now()) || (!session.isStreaming && mode.hasPendingSubmission())) continue;
					const pending = batch;
					const valid = () => active(origin) && connected && pending === batch;
					void pending.submit(mode, account, valid);
				} catch (error) {
					if (!warned)
						mode.showWarning(error instanceof TransferError ? error.message : "WeLink 读取失败，稍后重试");
					warned = true;
				}
			}
		};
		const lifetime = cleanup.move();
		void poll().finally(() => lifetime.dispose());
	} catch (error) {
		if (signal.aborted) return;
		const reason = error instanceof TransferError ? error.message : "WeLink 启动失败，请检查客户端和 wxsqlite.dll";
		// Keep /welink local even when connection setup failed.
		mode.yellowChat = { on: false, command: () => mode.showWarning(reason) };
		mode.showWarning(reason);
	}
}
