import * as path from "node:path";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { InteractiveMode } from "../modes/interactive-mode";
import { PromptDroppedError } from "../session/agent-session";
import type { PromptInputSource } from "../session/agent-session-types";
import { weLinkErrorCode, type WeLinkHost, WeLinkInbox } from "./inbox";

/** One receiver per agent directory. Viewing another room never changes the target. */
export function startWeLink(mode: InteractiveMode, startupReady: () => boolean = () => true): void {
	const { exitSignal: signal, session } = mode;
	if (signal.aborted) return;
	let lock: FileLockHandle | null = null;
	let inbox: WeLinkInbox | undefined;
	let stage = "lock";
	const stop = () => {
		inbox?.stop();
		lock?.release();
		mode.statusLine.setWeLinkActive(false);
	};
	try {
		const filename = path.join(session.settings.getAgentDir(), "welink.sqlite");
		lock = tryAcquireFileLock(filename);
		if (!lock) {
			logger.warn("WeLink inbox startup failed", { stage, code: "locked" });
			mode.showWarning("WeLink 已在其他进程运行");
			return;
		}
		const active = () => startupReady() && !signal.aborted && !mode.isShuttingDown && !session.isSessionTransitioning;
		stage = "queue-open";
		inbox = new WeLinkInbox(filename, {
			ready: () => active() && (session.isStreaming || !mode.hasPendingSubmission()),
			send: mainChatSender(mode, active),
			received: () => mode.showStatus("WeLink 收到新消息"),
			warn: message => mode.showWarning(message),
		});
		stage = "start";
		inbox.start();
		mode.statusLine.setWeLinkActive(true);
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
		if (!session.isIdleForInput()) {
			let becameIdle = false;
			try {
				await session.sendUserMessage(images.length ? [{ type: "text", text }, ...images] : text, {
					deliverAs: "steer",
					richText,
					inputSource,
					isStillCurrent: () => {
						if (!active()) return false;
						becameIdle = session.isIdleForInput();
						return !becameIdle;
					},
				});
			} catch (error) {
				// The native queue checks this guard after image preparation and before enqueueing.
				// Only an unadmitted steer that found the session idle may start a new turn instead.
				if (!(error instanceof PromptDroppedError) || !becameIdle || !active()) throw error;
			}
			if (!becameIdle) {
				delivered();
				return;
			}
		}
		await session.prompt(text, {
			images,
			richText,
			runCommands: false,
			expandPromptTemplates: false,
			userInitiated: true,
			inputSource,
			throwOnDrop: true,
			idleOnly: true,
			isStillCurrent: active,
			onInputStarted: delivered,
		});
	};
}
