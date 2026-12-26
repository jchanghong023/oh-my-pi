import * as path from "node:path";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { PdfConverter } from "../markit/converters/pdf";
import type { InteractiveMode } from "../modes/interactive-mode";
import type { PromptInputSource } from "../session/agent-session-types";
import { weLinkErrorCode, type WeLinkHost, WeLinkInbox } from "./inbox";

/** One receiver per agent directory. Viewing another room never changes the target. */
export function startWeLink(mode: InteractiveMode): void {
	const { exitSignal: signal, session } = mode;
	if (signal.aborted) return;
	let lock: FileLockHandle | null = null;
	let inbox: WeLinkInbox | undefined;
	let stage = "lock";
	const stop = () => {
		inbox?.stop();
		lock?.release();
	};
	try {
		const filename = path.join(session.settings.getAgentDir(), "welink.sqlite");
		lock = tryAcquireFileLock(filename);
		if (!lock) {
			logger.warn("WeLink inbox startup failed", { stage, code: "locked" });
			mode.showWarning("WeLink 已在其他进程运行");
			return;
		}
		const active = () => !signal.aborted && !mode.isShuttingDown && !session.isSessionTransitioning;
		stage = "queue-open";
		inbox = new WeLinkInbox(filename, {
			pdf: new PdfConverter(),
			ready: () => active() && (session.isStreaming || !mode.hasPendingSubmission()),
			send: mainChatSender(mode, active),
			received: () => mode.showStatus("WeLink 收到新消息"),
			warn: message => mode.showWarning(message),
		});
		stage = "start";
		mode.setHookStatus("welink", "WeLink");
		inbox.start();
		signal.addEventListener("abort", stop, { once: true });
	} catch (error) {
		logger.warn("WeLink inbox startup failed", { stage, code: weLinkErrorCode(error) });
		stop();
		mode.showWarning("WeLink 启动失败 " + String(error));
	}
}

export function mainChatSender(
	mode: InteractiveMode,
	active: () => boolean,
	inputSource: PromptInputSource = "welink",
): (
	input: Parameters<WeLinkHost["send"]>[0] & { richText?: readonly RichTextPart[] },
	delivered: () => void,
) => Promise<void> {
	const { session } = mode;
	return async ({ text, images, richText }, delivered) => {
		// A paused run has no stream to interrupt. An explicit steer also wakes
		// the native queue in that gap, without interpreting slash commands.
		if (!session.isGoalQueueIdle()) {
			await session.sendUserMessage(images.length ? [{ type: "text", text }, ...images] : text, {
				deliverAs: "steer",
				richText,
				inputSource,
				isStillCurrent: active,
			});
			delivered();
			return;
		}
		await session.prompt(text, {
			images,
			richText,
			runCommands: false,
			expandPromptTemplates: false,
			userInitiated: true,
			inputSource,
			throwOnDrop: true,
			isStillCurrent: active,
			onGoalQueueDelivered: delivered,
		});
	};
}
