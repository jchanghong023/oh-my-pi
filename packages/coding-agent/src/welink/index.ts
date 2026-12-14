import * as path from "node:path";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { PdfConverter } from "../markit/converters/pdf";
import type { InteractiveMode } from "../modes/interactive-mode";
import { WeLinkInbox } from "./inbox";

/** One receiver per agent directory. Viewing another room never changes the target. */
export function startWeLink(mode: InteractiveMode): void {
	const { dialogSignal: signal, session } = mode;
	if (signal.aborted || mode.isShuttingDown) return;
	let lock: FileLockHandle | null = null;
	let inbox: WeLinkInbox | undefined;
	const stop = () => {
		inbox?.stop();
		lock?.release();
	};
	try {
		const filename = path.join(session.settings.getAgentDir(), "welink.sqlite");
		lock = tryAcquireFileLock(filename);
		if (!lock) {
			mode.showWarning("WeLink 已在其他进程运行");
			return;
		}
		inbox = new WeLinkInbox(filename, {
			pdf: new PdfConverter(),
			session,
			ready: () => !mode.isShuttingDown && !mode.hasPendingSubmission() && !session.isSessionTransitioning,
			received: () => mode.showStatus("WeLink 收到新消息"),
			warn: message => mode.showWarning(message),
		});
		mode.setHookStatus("welink", "WeLink");
		inbox.start();
		signal.addEventListener("abort", stop, { once: true });
	} catch (error) {
		stop();
		mode.showWarning("WeLink 启动失败 " + String(error));
	}
}
