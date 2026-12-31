import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { directoryExists } from "@oh-my-pi/pi-utils/dirs";
import type { InteractiveMode } from "../modes/interactive-mode";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { listRecentProjects } from "../session/session-listing";
import { attachment, type Message } from "./yellow-transfer";

const help = [
	"/help 查看帮助",
	"/pwd 当前目录",
	"/list 历史项目目录",
	"/move 3 切换到列表第 3 个目录，保留对话",
	"/status 模型、目录和任务状态",
	"/stop 中断当前任务",
	"/new 在当前目录新建会话",
].join("\n");

export interface YellowCommand {
	command: string;
	text: string;
}

export function parseYellowCommand(record: Message): YellowCommand | undefined {
	const text = record.text.trim();
	const command = /^\/(help|pwd|list|move|status|stop|new)(?=\s|$)/.exec(text)?.[0];
	if (command && attachment(record.files) === undefined) return { command, text };
}

/** One directory snapshot per takeover. Never pass remote text to the local slash command dispatcher. */
export class YellowCommands {
	#directories: string[] = [];

	constructor(readonly cli: string[]) {}

	static busy(mode: InteractiveMode): boolean {
		const { session } = mode;
		return mode.hasPendingSubmission() || session.isBashRunning || session.isEvalRunning || !session.isIdleForInput();
	}

	async run(
		mode: InteractiveMode,
		input: YellowCommand | undefined,
		pending: () => boolean,
		current: () => boolean,
		onMoved: () => void = () => {},
	): Promise<string | null | undefined> {
		if (!input) return;
		const { command, text } = input;
		if (command !== "/move" && text !== command) return command + " 不接受参数，用法：" + command;
		const { session, sessionManager } = mode;
		const cwd = sessionManager.getCwd();
		const busy = () => pending() || YellowCommands.busy(mode);
		switch (command) {
			case "/help":
				return help;
			case "/pwd":
				return cwd;
			case "/list": {
				const projects = await listRecentProjects(Infinity);
				if (session.isSessionTransitioning) await session.waitForSessionTransition();
				if (!current() || cwd !== sessionManager.getCwd()) return null;
				this.#directories = projects.map(p => p.cwd);
				return (
					this.#directories.map((dir, i) => i + 1 + ". " + dir + (dir === cwd ? "（当前）" : "")).join("\n") ||
					"暂无历史项目"
				);
			}
			case "/status":
				return [
					"模型：" + (session.model?.id ?? "未选择"),
					"目录：" + cwd,
					"任务：" + (busy() ? "忙碌" : "空闲"),
				].join("\n");
			case "/stop": {
				const cancelled = pending();
				if (cancelled) mode.yellowChat?.clear?.();
				const withdrewSteer = session.withdrawUndeliveredSteering("yellow-welink");
				const loopPaused = mode.pauseLoop();
				if (loopPaused) mode.cancelPendingSubmission();
				const paused = loopPaused ? "\n已暂停循环" : "";
				if (mode.eventController.isAwaitingAsyncWork()) {
					const stopped = await mode.eventController.stopAwaitingAsyncWork();
					return (stopped ? "已停止等待，后台任务继续运行" : "未能停止等待，请重试或查看本机状态") + paused;
				}
				if (session.isRunActive || session.isStreaming) {
					await session.abort({ reason: USER_INTERRUPT_LABEL });
				} else if (session.isCompacting) {
					session.abortCompaction();
					return "已请求停止前台压缩" + paused;
				} else if (session.isBashRunning || session.isEvalRunning) {
					session.abortBash();
					session.abortEval();
				} else {
					if (cancelled || withdrewSteer) return "已取消待提交的群消息" + paused;
					return paused.trimStart() || "当前没有运行中的主任务";
				}
				return "已中断当前任务" + paused;
			}
			case "/new": {
				if (busy()) return "当前忙碌，请先停止任务或等待完成";
				const id = sessionManager.getSessionId();
				try {
					await mode.handleNewCommand();
				} catch (error) {
					if (sessionManager.getSessionId() === id) throw error;
					logger.warn("WeLink session initialization failed after creating a new session", { error });
					mode.showWarning("WeLink 已新建会话，但后续初始化失败，请检查本机状态");
				}
				return sessionManager.getSessionId() === id ? "未新建会话" : "已新建会话\n" + sessionManager.getCwd();
			}
			case "/move": {
				const number = /^\/move[ \t]+([1-9]\d*)$/.exec(text)?.[1];
				if (!number) return "用法：/move 正整数编号";
				const dir = this.#directories[Number(number) - 1];
				if (!dir || !path.isAbsolute(dir)) return "编号无效，请先发送 /list";
				if (busy()) return "当前忙碌，请先停止任务或等待完成";
				if (dir === cwd) return "已在当前目录\n" + cwd;
				if (!(await directoryExists(dir))) return "目录不存在或不可访问";
				await mode.moveToExistingDirectory(dir, () => current() && !busy(), onMoved);
				return path.relative(dir, sessionManager.getCwd()) === ""
					? "已切换目录\n" + sessionManager.getCwd()
					: "未切换目录";
			}
		}
	}
}
