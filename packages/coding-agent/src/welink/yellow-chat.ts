import * as path from "node:path";
import type { DeveloperMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { logger, parseHeifImageMimeType, postmortem } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { $env } from "@oh-my-pi/pi-utils/env";
import { windowsSystemDirectory } from "@oh-my-pi/pi-utils/windows-system-program";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToPlainCopy } from "../atoms/format";
import replyFormat from "../fork/prompts/session/yellow-welink-reply.md" with { type: "text" };
import { PdfConverter } from "../markit/converters/pdf";
import type { InteractiveMode } from "../modes/interactive-mode";
import { assistantText } from "../modes/view-model/overlays/copy-targets";
import type { AgentSession } from "../session/agent-session";
import { loadHeifImageInput, loadTranscodedImageInput } from "../utils/image-loading";
import { imageMime } from "./inbox";
import { mainChatSender } from "./index";
import { parseYellowCommand, YellowCommands } from "./yellow-commands";
import { clientPid, openHistory, TransferError, tryAcquireWeLinkLock, weLinkToolEnv } from "./yellow-history";
import { findReplyCli, replyFailures, replyPrefix, sendReply } from "./yellow-reply";
import { type Message, resolveAttachment } from "./yellow-transfer";

export class ChatBatch {
	readonly messages: Message[] = [];
	#submitting = false;
	#last = 0;
	#retries: { at: number; records: Message[] }[] = [];
	#warned = false;

	get pending() {
		return this.#submitting || this.messages.length > 0 || this.#retries.length > 0;
	}

	append(records: Message[], now: number) {
		for (const record of records) {
			if (record.text.trimStart().startsWith(replyPrefix) || (!record.text.trim() && !record.files)) continue;
			this.messages.push(record);
			this.#last = now;
		}
	}
	ready(now: number) {
		return (
			!this.#submitting &&
			((this.#retries.length > 0 && this.#retries[0].at <= now) ||
				(this.messages.length > 0 && now - this.#last >= 2000))
		);
	}
	async submit(mode: InteractiveMode, account: string, valid: () => boolean, now = Date.now()) {
		if (!this.ready(now)) return;
		this.#submitting = true;
		const retry = this.#retries[0];
		const records = retry && retry.at <= now ? this.#retries.shift()!.records : this.messages.splice(0);
		let admitted = false;
		let retryAt = 0;
		// Freeze this group before preparation. A newly quiet batch can submit
		// independently even while this one backs off.
		const delivered = () => {
			admitted = true;
			this.#warned = false;
			this.#submitting = false;
		};
		try {
			const input = await prepare(account, records);
			if (!valid()) return;
			if (!input.text && !input.images.length) {
				delivered();
				return;
			}
			await mainChatSender(
				mode,
				valid,
				"yellow-welink",
			)(input, () => {
				delivered();
				mode.showStatus("WeLink 收到新消息");
			});
		} catch {
			if (!admitted && valid()) {
				if (!this.#warned) mode.showWarning("WeLink 输入暂未接纳，稍后重试");
				this.#warned = true;
				retryAt = Date.now() + 10000;
			}
		} finally {
			// Admission releases the slot immediately even if the turn keeps running.
			if (!admitted) {
				if (retryAt) this.#retries.push({ at: retryAt, records });
				else this.#retries.unshift({ at: 0, records });
				this.#submitting = false;
			}
		}
	}
}

async function prepare(account: string, messages: Message[]) {
	const images: ImageContent[] = [];
	const parts: RichTextPart[] = [];
	const append = (part: RichTextPart) => {
		if (parts.length) parts.push("\n\n");
		parts.push(part);
	};
	// Like an inline paste, attachment text must bypass typed shortcut parsing before expansion.
	let pastes = 0;
	const appendAttachment = (content: string) => append({ type: "paste", n: ++pastes, content });
	const appendImage = (image: ImageContent) => {
		images.push(image);
		append({ type: "image", n: images.length, inline: true });
	};
	let total = 0;
	for (const message of messages) {
		try {
			const attachment = await resolveAttachment(account, message);
			if (!attachment) {
				if (message.text) append(message.text);
				continue;
			}
			const { name, found } = attachment;
			if (message.text && !message.text.includes("/:um_begin") && message.text !== name) append(message.text);
			const ext = path.extname(name || found?.file || "").toLowerCase();
			const mimeType = imageMime.get(ext);
			const transcode = ext === ".bmp" || ext === ".heic" || ext === ".heif";
			if (
				!found ||
				found.size > 128 * 1024 * 1024 ||
				total + found.size > 256 * 1024 * 1024 ||
				(!mimeType && !transcode && ext !== ".pdf")
			) {
				appendAttachment("[附件不可用 " + name + "]");
				continue;
			}
			total += found.size;
			const file = Bun.file(found.file);
			if (transcode) {
				const options = { path: found.file, resolvedPath: found.file, cwd: account, autoResize: true };
				const detectedMimeType =
					ext === ".bmp" ? "image/bmp" : parseHeifImageMimeType(await file.slice(0, 512).bytes());
				if (!detectedMimeType) {
					appendAttachment("[附件不可用 " + name + "]");
					continue;
				}
				const image =
					detectedMimeType === "image/bmp"
						? await loadTranscodedImageInput({ ...options, detectedMimeType })
						: await loadHeifImageInput({ ...options, detectedMimeType });
				appendImage({ type: "image", mimeType: image.mimeType, data: image.data });
			} else if (mimeType) appendImage({ type: "image", mimeType, data: (await file.bytes()).toBase64() });
			else
				appendAttachment(
					(await new PdfConverter().convert(Buffer.from(await file.arrayBuffer()), { filename: found.file }))
						.markdown,
				);
		} catch {
			append("[附件读取失败]");
		}
	}
	return { text: richTextToPlainCopy(parts), images, richText: images.length || pastes ? parts : undefined };
}

type ReplySession = Pick<AgentSession, "committedTranscriptGeneration" | "isSessionTransitioning"> & {
	sessionManager: Pick<AgentSession["sessionManager"], "getSessionId">;
};

interface ReplyOrigin {
	id: string;
	generation: number;
}

function replyOrigin(session: ReplySession): ReplyOrigin {
	return { id: session.sessionManager.getSessionId(), generation: session.committedTranscriptGeneration };
}

function replyBelongsToSession(session: ReplySession, origin: ReplyOrigin): boolean {
	return (
		origin.generation === session.committedTranscriptGeneration &&
		(session.isSessionTransitioning || origin.id === session.sessionManager.getSessionId())
	);
}

export function watchReplies(
	session: ReplySession &
		Pick<AgentSession, "subscribe"> & { agent: Pick<AgentSession["agent"], "setAssistantMessageEventInterceptor"> },
	send: (text: string, origin: ReplyOrigin) => void,
) {
	let origin = replyOrigin(session);
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") origin = replyOrigin(session);
	});
	session.agent.setAssistantMessageEventInterceptor((message, event) => {
		if (event.type !== "done" || event.reason === "length" || !replyBelongsToSession(session, origin)) return;
		const text = assistantText(message);
		if (text) send(text, origin);
	});
	return () => {
		unsubscribe();
		session.agent.setAssistantMessageEventInterceptor(undefined);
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
	const { session } = mode;
	const processExit = new AbortController();
	const signal = AbortSignal.any([mode.exitSignal, processExit.signal]);
	if (signal.aborted) return;
	using cleanup = new DisposableStack();
	try {
		const key = $env.WELINK_DB_KEY?.trim();
		if (!key) throw new TransferError("请先配置 WELINK_DB_KEY");
		const lock = tryAcquireWeLinkLock(path.join(windowsSystemDirectory(), "omp-yellow-welink-chat"));
		if (!lock) throw new TransferError("本机已有 yellowomp 会话正在运行");
		cleanup.defer(() => lock.release());
		const env = weLinkToolEnv();
		const initialClient = await clientPid(env);
		if (!initialClient) throw new TransferError("请先启动并登录 WeLink");
		let client = initialClient;
		let history = await openHistory(key, "yellowomp");
		cleanup.defer(() => history.close());
		if (signal.aborted) return;
		const { account, group } = history;
		let cursor: number | undefined = history.tail;
		let unreadIds: number[] | undefined;
		let boundaryCheck: { client: string; pid: Promise<string | undefined> } | undefined;
		let sessionId = mode.sessionManager.getSessionId();
		let cwd = mode.sessionManager.getCwd();
		let batch = new ChatBatch();
		let connected = true;
		let takeover: YellowCommands | null = null;
		cleanup.defer(installReplyFormat(session.agent, () => !!takeover));
		let outgoing = Promise.resolve();
		cleanup.defer(
			postmortem.register(
				"yellow-welink-send",
				() => {
					processExit.abort();
					return outgoing;
				},
				{ exitOnly: true, deadlineMs: 36000 },
			),
		);
		let epoch = 0;
		let directoryWork: Promise<void> | undefined;
		let switchWork: Promise<void> | undefined;
		const status = () => (takeover ? "WeLink 接管中" : "WeLink 仅接收");
		const refresh = () => mode.setHookStatus("welink", status());
		const active = (origin: number) =>
			!signal.aborted &&
			!mode.isShuttingDown &&
			!session.isSessionTransitioning &&
			origin === session.sessionTransitionGeneration;
		mode.yellowChat = {
			onFork: resetBoundary,
			get on() {
				return !!takeover;
			},
			clear() {
				batch = new ChatBatch();
			},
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
					directoryWork = undefined;
					switchWork = undefined;
					epoch++;
				} else if (args) {
					mode.showWarning("用法 /welink [on|off]");
					return;
				}
				refresh();
				mode.showStatus(status() + (takeover ? "，当前任务后续的进展和最终回复都会发到 " + history.groupName : ""));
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
			directoryWork = undefined;
			switchWork = undefined;
			epoch++;
			mode.showWarning("WeLink 已暂停收发，等待原账号和群恢复，可用 /welink off 关闭接管");
		}
		function reply(text: string, origin = replyOrigin(session)) {
			const cli = takeover?.cli;
			if (!cli || !connected || signal.aborted) return;
			const version = epoch;
			const current = () =>
				!signal.aborted &&
				!session.isDisposed &&
				connected &&
				version === epoch &&
				replyBelongsToSession(session, origin);
			outgoing = outgoing
				.then(async () => {
					if (!current()) return;
					const pid = await clientPid(env);
					if (!current()) return;
					if (pid !== client) {
						pause();
						return;
					}
					// Wait on the send queue, never in the session event callback: the transition
					// may need the old turn to end before it can commit or roll back.
					const reason = await sendReply(
						cli,
						env,
						group,
						text,
						() =>
							current() &&
							(session.isSessionTransitioning ? untilAborted(signal, session.waitForSessionTransition()) : true),
					);
					// Ending takeover stops later segments, not the local result of a started send.
					if (reason && !signal.aborted && !session.isDisposed)
						mode.showWarning("WeLink " + replyFailures[reason] + "，未自动重发");
				})
				.catch(() => {
					if (!current()) return;
					logger.warn("WeLink reply preparation failed");
					mode.showWarning("WeLink 回复准备失败，未自动重发");
				});
		}
		cleanup.defer(watchReplies(session, reply));
		function onMoved() {
			cwd = mode.sessionManager.getCwd();
			refresh();
		}
		function resetInput() {
			directoryWork = undefined;
			switchWork = undefined;
			sessionId = mode.sessionManager.getSessionId();
			cwd = mode.sessionManager.getCwd();
			batch = new ChatBatch();
			unreadIds = undefined;
			cursor = undefined;
			boundaryCheck = undefined;
			if (connected) {
				cursor = history.tail;
				boundaryCheck = { client, pid: clientPid(env).catch(() => undefined) };
			}
			refresh();
		}
		function resetBoundary() {
			try {
				resetInput();
			} catch {
				pause();
			}
		}
		// Capture the new baseline at the switch, before the next polling tick.
		cleanup.defer(session.onBeforeSessionSwitchHooks(() => ({ commit: resetBoundary, rollback() {} })));
		const poll = async () => {
			let nextCheck = performance.now() + 5000;
			let warning: string | undefined;
			const warn = (message: string) => {
				if (warning !== message) mode.showWarning(message);
				warning = message;
			};
			while (!signal.aborted) {
				await Bun.sleep(1000);
				if (signal.aborted) break;
				// A close awaiting confirmation may still be refused: pause without consuming the cursor.
				if (mode.isShuttingDown) continue;
				try {
					const check = boundaryCheck;
					if (check) {
						const pid = await check.pid;
						if (signal.aborted || mode.isShuttingDown || check !== boundaryCheck) continue;
						boundaryCheck = undefined;
						// A poll already in flight may have reopened the history since we captured its old tail.
						if (!connected || pid !== check.client || check.client !== client) cursor = undefined;
						if (pid !== client) pause();
					}
					if (performance.now() >= nextCheck) {
						nextCheck = performance.now() + 5000;
						const pid = await clientPid(env);
						if (!pid || pid !== client) pause();
						if (!pid) continue;
						if (!connected) {
							const reopened = await openHistory(key, "yellowomp");
							if (reopened.account !== account || reopened.group !== group) {
								reopened.close();
								warn("WeLink 账号或群已变更，未自动切换");
								continue;
							}
							history.close();
							history = reopened;
							client = pid;
							connected = true;
							mode.showStatus(`WeLink 已恢复 ${history.groupName} 群 ${group}`);
						}
					}
					if (signal.aborted || mode.isShuttingDown || session.isSessionTransitioning) continue;
					// A move keeps the conversation and its unread messages.
					if (sessionId !== mode.sessionManager.getSessionId()) resetInput();
					else if (cwd !== mode.sessionManager.getCwd()) onMoved();
					if (!connected || boundaryCheck) continue;
					if (cursor === undefined) {
						cursor = history.tail;
						mode.showWarning("WeLink 切换会话时无法确定收件位置，可能跳过了群消息，请重新发送");
					}
					const origin = session.sessionTransitionGeneration;
					// Retain failed IDs even if rows disappear, but catch up before testing the quiet window.
					const ids = unreadIds ? unreadIds.concat(history.after(unreadIds.at(-1)!)) : history.after(cursor);
					if (ids.length) {
						unreadIds = ids;
						const records = history.messages(ids);
						const commandOrigin = replyOrigin(session);
						unreadIds = undefined;
						for (const record of records) {
							if (!active(origin) || !connected) break;
							cursor = record.id;
							const input = takeover && record.text.trimStart().startsWith("/") && parseYellowCommand(record);
							if (!takeover || !input) {
								batch.append([record], Date.now());
								continue;
							}
							const control = takeover;
							const version = epoch;
							const switching = input.command === "/new" || input.command === "/move";
							const pending = batch.pending || (!!directoryWork && switching && YellowCommands.busy(mode));
							const current = () =>
								!signal.aborted &&
								!mode.isShuttingDown &&
								!session.isSessionTransitioning &&
								replyBelongsToSession(session, commandOrigin) &&
								control === takeover &&
								version === epoch &&
								connected &&
								cwd === mode.sessionManager.getCwd();
							const run = async () => {
								if (session.isSessionTransitioning)
									await untilAborted(signal, session.waitForSessionTransition());
								if (!current()) return;
								const result = await control
									.run(mode, input, () => pending, current, onMoved)
									.catch(() => (current() ? "命令执行失败，请检查本机状态" : null));
								if (result == null || control !== takeover || version !== epoch) return;
								if (input.command === "/new" || current()) reply(result);
							};
							// Serialize directory snapshots and dependent commands, not polling or interruption.
							if (input.command === "/list" || (directoryWork && input.command !== "/stop")) {
								const work: Promise<void> = (directoryWork ?? Promise.resolve())
									.then(run)
									.catch(() => {
										if (current()) mode.showWarning("WeLink 命令执行失败，请检查本机状态");
									})
									.finally(() => {
										if (directoryWork === work) directoryWork = undefined;
										if (switchWork === work) switchWork = undefined;
									});
								directoryWork = work;
								// Later input can batch and be cleared normally, but cannot run ahead of a switch.
								if (switching && !pending) switchWork = work;
							} else {
								await run();
								// A committed session switch baselined at the group tail.
								if (cursor !== record.id) break;
							}
						}
					}
					warning = undefined;
					const now = Date.now();
					if (switchWork || !batch.ready(now) || (!session.isStreaming && mode.hasPendingSubmission())) continue;
					const pending = batch;
					const valid = () => active(origin) && connected && pending === batch;
					void pending.submit(mode, account, valid, now);
				} catch (error) {
					warn(error instanceof TransferError ? error.message : "WeLink 读取失败，稍后重试");
				}
			}
		};
		const lifetime = cleanup.move();
		void poll().finally(async () => {
			try {
				await outgoing;
			} finally {
				lifetime.dispose();
			}
		});
	} catch (error) {
		if (signal.aborted) return;
		const reason = error instanceof TransferError ? error.message : "WeLink 启动失败，请检查客户端和 wxsqlite.dll";
		// Keep /welink local even when connection setup failed.
		mode.yellowChat = { on: false, command: () => mode.showWarning(reason) };
		mode.showWarning(reason);
	}
}
